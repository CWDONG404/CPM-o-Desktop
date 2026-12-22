/**
 * 前台 take_photo 的高清抓拍（utils/photoCapture）：
 * - PHOTO_UPLOAD_MAX_BYTES 与协议 INTERACTION_PHOTO_MAX_BYTES 相等（admin-web 运行时不引协议包，靠这里钉住镜像）；
 * - encodeVideoFrame：原尺寸画布、JPEG 0.92 起编，超上限逐级降质量；降到底仍超 → too_large；画面没出来 → not_ready；
 * - capturePhoto：同一条轨道临时调到 4K ideal（保留原约束）→ 按新尺寸抓 → 无论成败按换档前的实际宽高复原；
 *   调不高就按当前画面拍、不复原；画面暂停（track.enabled=false）→ paused、轨道结束 → not_ready，都不碰分辨率。
 * 纯 Node：canvas / video / FileReader 用桩。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTERACTION_PHOTO_MAX_BYTES } from '@cpmo/protocol';
import {
  PHOTO_CONSTRAINT_TIMEOUT_MS,
  PHOTO_FALLBACK_QUALITIES,
  PHOTO_IDEAL_SIZE,
  PHOTO_JPEG_QUALITY,
  PHOTO_UPLOAD_MAX_BYTES,
  PhotoCaptureError,
  capturePhoto,
  encodeVideoFrame,
  photoTrackProblem,
} from '../src/utils/photoCapture';

/** 每次 toBlob 的「质量 → 字节数」（缺省都给 1000 字节）。 */
let blobSizes: Record<number, number> = {};
let contextAvailable = true;
const toBlobQualities: number[] = [];
const canvases: Array<{ width: number; height: number; drawn: Array<[unknown, number, number, number, number]> }> = [];

function fakeCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    drawn: [] as Array<[unknown, number, number, number, number]>,
    getContext: () => (contextAvailable ? { drawImage: (source: unknown, x: number, y: number, w: number, h: number) => canvas.drawn.push([source, x, y, w, h]) } : null),
    toBlob: (callback: (blob: Blob | null) => void, type: string, quality: number) => {
      expect(type).toBe('image/jpeg');
      toBlobQualities.push(quality);
      const size = blobSizes[quality] ?? 1000;
      callback(new Blob([new Uint8Array(size).fill(65)], { type }));
    },
  };
  canvases.push(canvas);
  return canvas;
}

/** 最小 FileReader：readAsDataURL → data:<type>;base64,<…>。 */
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

class FakeTrack {
  enabled = true;
  readyState: MediaStreamTrackState = 'live';
  settings: { width: number; height: number } = { width: 640, height: 480 };
  /** 摄像头最高能给到的档位（applyConstraints 按 ideal 落到不超过它的尺寸）。 */
  max = { width: 1920, height: 1080 };
  rejectApply = false;
  /** 换档 promise 永不落定（模拟个别 WebKit 版本卡住）。 */
  hangApply = false;
  readonly applied: MediaTrackConstraints[] = [];
  getSettings(): MediaTrackSettings {
    return { ...this.settings, deviceId: 'cam-1' };
  }
  getConstraints(): MediaTrackConstraints {
    return { deviceId: { exact: 'cam-1' } };
  }
  async applyConstraints(constraints: MediaTrackConstraints): Promise<void> {
    this.applied.push(constraints);
    if (this.rejectApply) throw new Error('OverconstrainedError');
    if (this.hangApply) return new Promise<void>(() => undefined);
    const width = (constraints.width as ConstrainULongRange | undefined)?.ideal ?? this.settings.width;
    const height = (constraints.height as ConstrainULongRange | undefined)?.ideal ?? this.settings.height;
    this.settings = { width: Math.min(width, this.max.width), height: Math.min(height, this.max.height) };
  }
}

/** 假预览 <video>：尺寸跟着轨道当前档位走（换档即生效）。 */
function fakeVideo(track: FakeTrack): HTMLVideoElement {
  return {
    get videoWidth() {
      return track.settings.width;
    },
    get videoHeight() {
      return track.settings.height;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as HTMLVideoElement;
}

beforeAll(() => {
  vi.stubGlobal('window', {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
  });
  vi.stubGlobal('document', { createElement: (tag: string) => (tag === 'canvas' ? fakeCanvas() : {}) });
  vi.stubGlobal('FileReader', FakeFileReader);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  blobSizes = {};
  contextAvailable = true;
  toBlobQualities.length = 0;
  canvases.length = 0;
});

describe('照片字节上限', () => {
  it('与协议 INTERACTION_PHOTO_MAX_BYTES 相等', () => {
    expect(PHOTO_UPLOAD_MAX_BYTES).toBe(INTERACTION_PHOTO_MAX_BYTES);
  });
});

describe('encodeVideoFrame', () => {
  const video = { videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;

  it('原尺寸画布、0.92 起编；不超上限就用第一档', async () => {
    const photo = await encodeVideoFrame(video, 5_000);
    expect(toBlobQualities).toEqual([PHOTO_JPEG_QUALITY]);
    expect(canvases[0]).toMatchObject({ width: 1920, height: 1080 });
    expect(canvases[0]!.drawn[0]?.slice(1)).toEqual([0, 0, 1920, 1080]);
    expect(photo).toMatchObject({ width: 1920, height: 1080, bytes: 1000 });
    // base64 不带 data: 前缀，解出来就是 JPEG 字节
    expect(photo.data.startsWith('data:')).toBe(false);
    expect(Buffer.from(photo.data, 'base64').length).toBe(1000);
  });

  it('超上限逐级降质量，落在第一个不超的档位', async () => {
    blobSizes = { [PHOTO_JPEG_QUALITY]: 9_000, [PHOTO_FALLBACK_QUALITIES[0]]: 6_000, [PHOTO_FALLBACK_QUALITIES[1]]: 2_500 };
    const photo = await encodeVideoFrame(video, 3_000);
    expect(toBlobQualities).toEqual([PHOTO_JPEG_QUALITY, PHOTO_FALLBACK_QUALITIES[0], PHOTO_FALLBACK_QUALITIES[1]]);
    expect(photo.bytes).toBe(2_500);
  });

  it('降到最低一档仍超上限 → too_large', async () => {
    blobSizes = Object.fromEntries([PHOTO_JPEG_QUALITY, ...PHOTO_FALLBACK_QUALITIES].map((quality) => [quality, 10_000]));
    await expect(encodeVideoFrame(video, 3_000)).rejects.toMatchObject({ name: 'PhotoCaptureError', code: 'too_large' });
    expect(toBlobQualities).toEqual([PHOTO_JPEG_QUALITY, ...PHOTO_FALLBACK_QUALITIES]);
  });

  it('画面还没出来 → not_ready；画布不可用 → encode_failed', async () => {
    await expect(encodeVideoFrame({ videoWidth: 0, videoHeight: 0 } as HTMLVideoElement, 3_000)).rejects.toMatchObject({ code: 'not_ready' });
    contextAvailable = false;
    await expect(encodeVideoFrame(video, 3_000)).rejects.toMatchObject({ code: 'encode_failed' });
  });
});

describe('capturePhoto', () => {
  it('临时调到 4K ideal（保留原约束）→ 按新档位抓 → 按换档前的实际宽高复原', async () => {
    const track = new FakeTrack();
    const photo = await capturePhoto(track as unknown as MediaStreamTrack, fakeVideo(track), { maxBytes: 5_000 });
    expect(photo).toMatchObject({ width: 1920, height: 1080 });
    expect(canvases[0]).toMatchObject({ width: 1920, height: 1080 });
    expect(track.applied[0]).toEqual({ deviceId: { exact: 'cam-1' }, width: { ideal: PHOTO_IDEAL_SIZE.width }, height: { ideal: PHOTO_IDEAL_SIZE.height } });
    expect(track.applied[1]).toEqual({ deviceId: { exact: 'cam-1' }, width: { ideal: 640 }, height: { ideal: 480 } });
    expect(track.settings).toEqual({ width: 640, height: 480 });
  });

  it('编码失败也照样复原分辨率', async () => {
    const track = new FakeTrack();
    contextAvailable = false;
    await expect(capturePhoto(track as unknown as MediaStreamTrack, fakeVideo(track), { maxBytes: 5_000 })).rejects.toBeInstanceOf(PhotoCaptureError);
    expect(track.applied).toHaveLength(2);
    expect(track.settings).toEqual({ width: 640, height: 480 });
  });

  it('调不高（OverconstrainedError）：按当前画面拍，不发复原', async () => {
    const track = new FakeTrack();
    track.rejectApply = true;
    const photo = await capturePhoto(track as unknown as MediaStreamTrack, fakeVideo(track), { maxBytes: 5_000 });
    expect(photo).toMatchObject({ width: 640, height: 480 });
    expect(track.applied).toHaveLength(1);
  });

  it('换档 promise 卡住不落定：到点按当前画面拍，复原同样限时，整体不挂死', async () => {
    vi.useFakeTimers();
    try {
      const track = new FakeTrack();
      track.hangApply = true;
      const pending = capturePhoto(track as unknown as MediaStreamTrack, fakeVideo(track), { maxBytes: 5_000 });
      await vi.advanceTimersByTimeAsync(PHOTO_CONSTRAINT_TIMEOUT_MS * 3 + 2_000);
      const photo = await pending;
      expect(photo).toMatchObject({ width: 640, height: 480 });
      // 超时也按已调高处理：照样发了复原
      expect(track.applied).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('onShutter 在画面定格（画到画布）那一刻回调，早于编码', async () => {
    const track = new FakeTrack();
    const order: string[] = [];
    const originalLength = toBlobQualities.length;
    await capturePhoto(track as unknown as MediaStreamTrack, fakeVideo(track), {
      maxBytes: 5_000,
      onShutter: () => order.push(`shutter:drawn=${canvases[0]?.drawn.length ?? 0}:encoded=${toBlobQualities.length - originalLength}`),
    });
    expect(order).toEqual(['shutter:drawn=1:encoded=0']);
  });

  it('upscale=false：不碰分辨率', async () => {
    const track = new FakeTrack();
    await capturePhoto(track as unknown as MediaStreamTrack, fakeVideo(track), { maxBytes: 5_000, upscale: false });
    expect(track.applied).toHaveLength(0);
  });

  it('画面暂停 → paused；轨道已结束 → not_ready；都不碰分辨率', async () => {
    const paused = new FakeTrack();
    paused.enabled = false;
    expect(photoTrackProblem(paused)).toBe('paused');
    await expect(capturePhoto(paused as unknown as MediaStreamTrack, fakeVideo(paused), { maxBytes: 5_000 })).rejects.toMatchObject({ code: 'paused' });
    expect(paused.applied).toHaveLength(0);
    const ended = new FakeTrack();
    ended.readyState = 'ended';
    await expect(capturePhoto(ended as unknown as MediaStreamTrack, fakeVideo(ended), { maxBytes: 5_000 })).rejects.toMatchObject({ code: 'not_ready' });
    expect(photoTrackProblem(undefined)).toBe('not_ready');
  });
});
