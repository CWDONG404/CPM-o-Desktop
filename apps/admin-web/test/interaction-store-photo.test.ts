/**
 * 会话 store 的前台 take_photo（store/interactionSession × utils/photoCapture × store/photoShutter）：
 * 真 store + 假 WebSocket + 假摄像头 / <video> / canvas / FileReader，验证
 * - 没开摄像头：client.photo.request 立刻回 camera_off（只回一次、带原 requestId）；
 * - 开着摄像头：delaySeconds=0 直接抓——同一条轨道临时调高到摄像头最高档（4K ideal）抓原尺寸一帧，回 taken（base64 JPEG + 宽高），
 *   快门闪一下，抓完轨道复原到原尺寸；
 * - 倒计时中来了新请求：上一张回 cancelled（countdown_aborted），新的一张照常拍；
 * - 会话结束：倒计时随会话收口（数字清掉，不再回结果）；
 * - photo.taken：失效照片查询前缀（对话流内联 / 成果页一起刷新）+ 一句成功提示（走 messages.photos）。
 * 纯 Node：window / WebSocket / fetch / navigator / document 用桩，antd message 记成数组。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ toasts: [] as Array<[string, string]> }));

vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  return {
    ...actual,
    sinkSelectionSupported: () => false,
    createMicCapture: async () => ({ readLevel: () => 0, close: () => undefined, label: 'mic', deviceId: undefined }),
    PcmPlayer: class {
      enqueue(): void {}
      clear(): boolean {
        return false;
      }
      outputLevel(): number {
        return 0;
      }
      isPlaying(): boolean {
        return false;
      }
      close(): void {}
      async setSinkId(): Promise<void> {}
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

/** 能换档的假摄像头轨道：applyConstraints 按 ideal 落到不超过 max 的尺寸。 */
class FakeCameraTrack {
  enabled = true;
  readyState: MediaStreamTrackState = 'live';
  onended: (() => void) | null = null;
  settings = { width: 640, height: 480 };
  readonly max = { width: 1920, height: 1080 };
  readonly applied: MediaTrackConstraints[] = [];
  stop(): void {
    this.readyState = 'ended';
  }
  getSettings(): MediaTrackSettings {
    return { ...this.settings };
  }
  getConstraints(): MediaTrackConstraints {
    return {};
  }
  async applyConstraints(constraints: MediaTrackConstraints): Promise<void> {
    this.applied.push(constraints);
    const width = (constraints.width as ConstrainULongRange | undefined)?.ideal ?? this.settings.width;
    const height = (constraints.height as ConstrainULongRange | undefined)?.ideal ?? this.settings.height;
    this.settings = { width: Math.min(width, this.max.width), height: Math.min(height, this.max.height) };
  }
}

class FakeStream {
  constructor(readonly track: FakeCameraTrack) {}
  getTracks(): FakeCameraTrack[] {
    return [this.track];
  }
  getVideoTracks(): FakeCameraTrack[] {
    return [this.track];
  }
}

/** 假 <video>：尺寸跟着绑的流的当前档位走。 */
function fakeVideoElement() {
  return {
    muted: false,
    playsInline: false,
    srcObject: null as FakeStream | null,
    get videoWidth() {
      return this.srcObject?.track.settings.width ?? 0;
    },
    get videoHeight() {
      return this.srcObject?.track.settings.height ?? 0;
    },
    play: () => Promise.resolve(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

/** 假 canvas：drawImage 记下画了多大；toBlob 给出「<宽>x<高>」字样的 JPEG 字节（便于断言抓的是原尺寸）。 */
function fakeCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => undefined, fillRect: () => undefined, fillText: () => undefined, measureText: () => ({ width: 0 }) }),
    toBlob: (callback: (blob: Blob | null) => void, type: string) => callback(new Blob([`${canvas.width}x${canvas.height}`], { type })),
    toDataURL: () => 'data:image/jpeg;base64,',
  };
  return canvas;
}

class FakeFileReader {
  result: string | null = null;
  error: Error | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onload?.();
    });
  }
}

type SentFrame = { type: string; requestId?: string; status?: string; message?: string; jpeg?: string; width?: number; height?: number; mimeType?: string };

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.OPEN;
  sent: SentFrame[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as SentFrame);
  }
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;
let shutter: typeof import('../src/store/photoShutter')['usePhotoShutter'];
let cameraTrack: FakeCameraTrack | undefined;

function push(frame: Record<string, unknown>): void {
  FakeSocket.last?.onmessage?.({ data: JSON.stringify(frame) });
}
const photoResults = (): SentFrame[] => (FakeSocket.last?.sent ?? []).filter((frame) => frame.type === 'client.photo.result');
const resultFor = (requestId: string): SentFrame | undefined => photoResults().find((frame) => frame.requestId === requestId);

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: 'test.local', hostname: 'test.local', search: '' },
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
  vi.stubGlobal('document', { createElement: (tag: string) => (tag === 'canvas' ? fakeCanvas() : fakeVideoElement()) });
  vi.stubGlobal('FileReader', FakeFileReader);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('navigator', {
    language: 'zh-CN',
    languages: ['zh-CN'],
    mediaDevices: {
      getUserMedia: async () => {
        cameraTrack = new FakeCameraTrack();
        return new FakeStream(cameraTrack);
      },
      enumerateDevices: async () => [{ kind: 'videoinput', deviceId: 'cam-1', label: 'FaceTime', groupId: 'g' }],
      addEventListener: () => undefined,
    },
  });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', async () => ({ status: 200, json: async () => ({ code: 0, msg: 'ok', data: [] }) }));
  ({ useInteractionSessionStore: store } = await import('../src/store/interactionSession'));
  ({ usePhotoShutter: shutter } = await import('../src/store/photoShutter'));
  const { useLocaleStore } = await import('../src/i18n/locale');
  useLocaleStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
  await store.getState().connect({ muteOnConnect: false, video: true });
  FakeSocket.last?.onopen?.();
  push({ type: 'session.state', active: true, muted: false, mediaMode: 'video' });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('前台 take_photo', () => {
  it('没开摄像头：立刻回 camera_off（带原 requestId，只回一次）', () => {
    expect(store.getState().videoSource).toBeNull();
    push({ type: 'client.photo.request', requestId: 'r-off', delaySeconds: 3, timeoutMs: 20_000 });
    expect(photoResults()).toEqual([{ type: 'client.photo.result', requestId: 'r-off', status: 'camera_off' }]);
    expect(shutter.getState().countdown).toBeNull();
  });

  it('开着摄像头、不倒计时：临时调到最高档抓原尺寸一帧，回 taken，快门闪一下，抓完复原', async () => {
    await store.getState().openCamera();
    expect(store.getState().videoSource).toBe('camera');
    const flashBefore = shutter.getState().flashNonce;
    push({ type: 'client.photo.request', requestId: 'r-now', delaySeconds: 0, timeoutMs: 20_000 });
    await vi.waitFor(() => expect(resultFor('r-now')).toBeDefined(), { timeout: 3_000 });
    const result = resultFor('r-now')!;
    expect(result).toMatchObject({ status: 'taken', mimeType: 'image/jpeg', width: 1920, height: 1080 });
    expect(Buffer.from(result.jpeg ?? '', 'base64').toString()).toBe('1920x1080');
    expect(shutter.getState().flashNonce).toBe(flashBefore + 1);
    expect(cameraTrack?.applied[0]).toMatchObject({ width: { ideal: 3840 }, height: { ideal: 2160 } });
    expect(cameraTrack?.settings).toEqual({ width: 640, height: 480 });
  });

  it('倒计时中来了新请求：上一张回 cancelled（countdown_aborted），新的一张照常拍', async () => {
    push({ type: 'client.photo.request', requestId: 'r-slow', delaySeconds: 5, timeoutMs: 30_000 });
    expect(shutter.getState().countdown).toBe(5);
    push({ type: 'client.photo.request', requestId: 'r-fast', delaySeconds: 0, timeoutMs: 20_000 });
    await vi.waitFor(() => expect(resultFor('r-fast')).toBeDefined(), { timeout: 3_000 });
    expect(resultFor('r-slow')).toMatchObject({ status: 'cancelled', message: 'countdown_aborted' });
    expect(resultFor('r-fast')?.status).toBe('taken');
    expect(shutter.getState().countdown).toBeNull();
    expect(photoResults().filter((frame) => frame.requestId === 'r-slow')).toHaveLength(1);
  });

  it('两张紧挨着拍（都不倒计时）：串行抓拍——换档 / 复原不交错，两张都按最高档拍成', async () => {
    const track = cameraTrack!;
    const appliedBefore = track.applied.length;
    push({ type: 'client.photo.request', requestId: 'r-a', delaySeconds: 0, timeoutMs: 20_000 });
    push({ type: 'client.photo.request', requestId: 'r-b', delaySeconds: 0, timeoutMs: 20_000 });
    await vi.waitFor(() => expect(resultFor('r-b')).toBeDefined(), { timeout: 3_000 });
    expect(resultFor('r-a')).toMatchObject({ status: 'taken', width: 1920, height: 1080 });
    expect(resultFor('r-b')).toMatchObject({ status: 'taken', width: 1920, height: 1080 });
    const widths = track.applied.slice(appliedBefore).map((constraints) => (constraints.width as ConstrainULongRange).ideal);
    expect(widths).toEqual([3840, 640, 3840, 640]);
    expect(track.settings).toEqual({ width: 640, height: 480 });
  });

  it('photo.taken：失效照片查询前缀 + 成功提示（messages.photos）', async () => {
    const { queryClient } = await import('../src/queryClient');
    const { PHOTOS_QUERY_KEY } = await import('../src/api/photos');
    const { getMessages } = await import('../src/i18n/messages');
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    push({
      type: 'photo.taken',
      photo: { id: 'ph_0123456789abcdef', sessionId: 's1', width: 1920, height: 1080, bytes: 2_400_000, mimeType: 'image/jpeg', createdAt: 1_700_000_000_000 },
      ts: 1_700_000_000_100,
    });
    expect(spy).toHaveBeenCalledWith({ queryKey: PHOTOS_QUERY_KEY });
    expect(fake.toasts.at(-1)).toEqual(['success', getMessages('zh-CN').photos.takenToast]);
    spy.mockRestore();
  });

  it('会话结束：倒计时随会话收口（数字清掉，不再回结果）', async () => {
    push({ type: 'client.photo.request', requestId: 'r-end', delaySeconds: 4, timeoutMs: 30_000 });
    expect(shutter.getState().countdown).toBe(4);
    const socket = FakeSocket.last!;
    store.getState().disconnect();
    expect(shutter.getState().countdown).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(socket.sent.some((frame) => frame.requestId === 'r-end')).toBe(false);
  });
});
