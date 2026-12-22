/**
 * 抓帧画布（utils/videoCompositor）：
 * - fitFrameSize：长边封顶 1280、等比、偶数像素；小图不放大；
 * - compositeLayout：屏幕在左完整保留，右侧摄像头栏宽 = 屏幕宽 × 25%，摄像头按原比例放栏顶、标签下方；整帧长边封顶 1280；
 * - FrameComposer：栏底 → 屏幕 → 摄像头 → 「屏幕」「摄像头」两个标签；画布尺寸不变不重设；摄像头没出帧时栏里留黑、布局不跳；
 *   主画面没出帧 grab 返回 undefined；尺寸锁：画面尺寸变了等比缩进锁定尺寸、补黑边（MiniCPM-o 5.5 服务端要求同一会话帧尺寸不变）；
 *   画中画才有预览流，单路返回 null（调用方用原流）；stop 停预览轨道。
 * 纯 Node：canvas / video / requestAnimationFrame 用桩。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CAMERA_LABEL, FrameComposer, SCREEN_LABEL, compositeLayout, containRect, fitFrameSize, labelPadding } from '../src/utils/videoCompositor';

describe('fitFrameSize', () => {
  it('长边封顶 1280，等比、偶数像素', () => {
    expect(fitFrameSize({ width: 3456, height: 2234 })).toEqual({ width: 1280, height: 828 });
    expect(fitFrameSize({ width: 1920, height: 1080 })).toEqual({ width: 1280, height: 720 });
    expect(fitFrameSize({ width: 1080, height: 1920 })).toEqual({ width: 720, height: 1280 });
    expect(fitFrameSize({ width: 2880, height: 1800 })).toEqual({ width: 1280, height: 800 });
  });

  it('小于上限不放大（摄像头 640×480 原样）', () => {
    expect(fitFrameSize({ width: 640, height: 480 })).toEqual({ width: 640, height: 480 });
    expect(fitFrameSize({ width: 641, height: 481 })).toEqual({ width: 642, height: 482 });
  });
});

describe('compositeLayout', () => {
  it('16:10 屏幕 + 4:3 摄像头：整帧 1280×640，屏幕 1024 宽完整保留，摄像头栏 256 宽、摄像头放栏顶标签下方', () => {
    const layout = compositeLayout({ width: 2880, height: 1800 }, { width: 640, height: 480 });
    expect(layout.canvas).toEqual({ width: 1280, height: 640 });
    expect(layout.screen).toEqual({ x: 0, y: 0, width: 1024, height: 640 });
    expect(layout.column).toEqual({ x: 1024, y: 0, width: 256, height: 640 });
    expect(layout.labelSize).toBe(38);
    const top = layout.cameraLabel.y + layout.labelSize + 2 * labelPadding(layout.labelSize);
    expect(layout.camera).toEqual({ x: 1024, y: top + layout.cameraLabel.y, width: 256, height: 192 });
    expect(layout.screenLabel).toEqual({ x: layout.cameraLabel.y, y: layout.cameraLabel.y });
    expect(layout.cameraLabel.x).toBe(1024 + layout.cameraLabel.y);
  });

  it('16:9 屏幕：整帧约 2.22:1；摄像头尺寸未知按 4:3；栏放不下时摄像头按比例缩、水平居中', () => {
    const wide = compositeLayout({ width: 1920, height: 1080 }, { width: 0, height: 0 });
    expect(wide.canvas).toEqual({ width: 1280, height: 576 });
    expect(wide.screen.width + wide.column.width).toBe(1280);
    expect(wide.camera.height).toBe(Math.round(wide.column.width * 0.75));
    // 极扁的屏幕：栏高不够放下按宽铺满的摄像头 → 按高缩、居中
    const flat = compositeLayout({ width: 3200, height: 400 }, { width: 640, height: 480 });
    expect(flat.camera.y + flat.camera.height).toBeLessThanOrEqual(flat.canvas.height);
    expect(flat.camera.width).toBeLessThan(flat.column.width);
    expect(flat.camera.x - flat.column.x).toBe(Math.round((flat.column.width - flat.camera.width) / 2));
  });
});

interface FakeCanvas {
  width: number;
  height: number;
  widthSets: number;
  calls: string[];
  getContext(): unknown;
  toDataURL(type: string, quality: number): string;
  captureStream?: (fps: number) => { getTracks(): Array<{ stopped: boolean; stop(): void }> };
}

function fakeVideo(width: number, height: number, name: string): HTMLVideoElement {
  return { videoWidth: width, videoHeight: height, name } as unknown as HTMLVideoElement;
}

let canvases: FakeCanvas[] = [];
let rafCallbacks: Array<(now: number) => void> = [];

beforeEach(() => {
  canvases = [];
  rafCallbacks = [];
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected ${tag}`);
      let width = 0;
      const canvas: FakeCanvas = {
        get width() {
          return width;
        },
        set width(value: number) {
          width = value;
          canvas.widthSets += 1;
        },
        height: 0,
        widthSets: 0,
        calls: [],
        getContext: () => ({
          set fillStyle(value: string) {
            canvas.calls.push(`fill:${value}`);
          },
          font: '',
          textBaseline: '',
          measureText: (text: string) => ({ width: text.length * 10 }),
          fillText: (text: string, x: number, y: number) => canvas.calls.push(`text:${text}@${x},${y}`),
          drawImage: (source: { name: string }, x: number, y: number, w: number, h: number) => canvas.calls.push(`draw:${source.name}@${x},${y},${w}x${h}`),
          fillRect: (x: number, y: number, w: number, h: number) => canvas.calls.push(`rect@${x},${y},${w}x${h}`),
        }),
        toDataURL: (type: string, quality: number) => `data:${type};q=${quality};base64,QUJD`,
        captureStream: () => {
          const track = { stopped: false, stop: () => void (track.stopped = true) };
          return { getTracks: () => [track] };
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  });
  vi.stubGlobal('requestAnimationFrame', (callback: (now: number) => void) => {
    rafCallbacks.push(callback);
    return rafCallbacks.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('FrameComposer', () => {
  it('屏幕 + 摄像头：栏底 → 屏幕 → 摄像头 → 两个标签；JPEG q=0.7 去掉 data: 前缀', () => {
    const composer = new FrameComposer(fakeVideo(2880, 1800, 'screen'), fakeVideo(640, 480, 'camera'));
    expect(composer.grab()).toEqual({ jpeg: 'QUJD', size: { width: 1280, height: 640 } });
    const canvas = canvases[0]!;
    expect([canvas.width, canvas.height]).toEqual([1280, 640]);
    const layout = compositeLayout({ width: 2880, height: 1800 }, { width: 640, height: 480 });
    const pad = labelPadding(layout.labelSize);
    const box = (text: string) => `rect@${text === SCREEN_LABEL ? layout.screenLabel.x : layout.cameraLabel.x},${layout.screenLabel.y},${text.length * 10 + 2 * pad}x${layout.labelSize + 2 * pad}`;
    expect(canvas.calls).toEqual([
      'fill:#000000',
      'rect@1024,0,256x640',
      'draw:screen@0,0,1024x640',
      `draw:camera@${layout.camera.x},${layout.camera.y},${layout.camera.width}x${layout.camera.height}`,
      'fill:#191919',
      box(SCREEN_LABEL),
      'fill:#ffffff',
      `text:${SCREEN_LABEL}@${layout.screenLabel.x + pad},${layout.screenLabel.y + pad}`,
      'fill:#191919',
      box(CAMERA_LABEL),
      'fill:#ffffff',
      `text:${CAMERA_LABEL}@${layout.cameraLabel.x + pad},${layout.cameraLabel.y + pad}`,
    ]);
  });

  it('画布尺寸不变不重设（重设会重新分配底层缓冲）', () => {
    const composer = new FrameComposer(fakeVideo(1920, 1080, 'screen'));
    composer.grab();
    composer.grab();
    composer.grab();
    expect(canvases[0]!.widthSets).toBe(1);
  });

  it('摄像头还没出帧：栏里留黑、布局不跳，屏幕和标签照画', () => {
    const composer = new FrameComposer(fakeVideo(1920, 1080, 'screen'), fakeVideo(0, 0, 'camera'));
    composer.grab();
    const calls = canvases[0]!.calls;
    expect(calls.filter((call) => call.startsWith('draw:'))).toEqual([`draw:screen@0,0,${compositeLayout({ width: 1920, height: 1080 }, { width: 0, height: 0 }).screen.width}x576`]);
    expect(calls.filter((call) => call.startsWith('text:')).map((call) => call.split('@')[0])).toEqual([`text:${SCREEN_LABEL}`, `text:${CAMERA_LABEL}`]);
  });

  it('尺寸锁：拍照换档 4:3 → 16:9 后，帧仍是锁定的 640×480（等比缩进、上下补黑边）；同尺寸不另画', () => {
    const video = fakeVideo(640, 480, 'camera');
    const composer = new FrameComposer(video);
    const first = composer.grab()!;
    expect(first.size).toEqual({ width: 640, height: 480 });
    expect(composer.grab(first.size)!.size).toEqual({ width: 640, height: 480 });
    expect(canvases).toHaveLength(1);
    (video as unknown as { videoWidth: number; videoHeight: number }).videoWidth = 1920;
    (video as unknown as { videoWidth: number; videoHeight: number }).videoHeight = 1080;
    const raised = composer.grab(first.size)!;
    expect(raised.size).toEqual({ width: 640, height: 480 });
    const out = canvases[1]!;
    expect([out.width, out.height]).toEqual([640, 480]);
    expect(out.calls).toEqual(['fill:#000000', 'rect@0,0,640x480', 'draw:undefined@0,60,640x360']);
    expect(containRect({ width: 1280, height: 720 }, { width: 640, height: 480 })).toEqual({ x: 0, y: 60, width: 640, height: 360 });
  });

  it('主画面没出帧：grab 返回 undefined（调用方下一块再试）', () => {
    const composer = new FrameComposer(fakeVideo(0, 0, 'screen'), fakeVideo(640, 480, 'camera'));
    expect(composer.grab()).toBeUndefined();
  });

  it('单路没有预览流（用原流）；屏幕 + 摄像头给画布流，stop 停掉预览轨道', () => {
    expect(new FrameComposer(fakeVideo(640, 480, 'camera')).startPreview()).toBeNull();
    const composer = new FrameComposer(fakeVideo(1920, 1080, 'screen'), fakeVideo(640, 480, 'camera'));
    const preview = composer.startPreview();
    expect(preview).not.toBeNull();
    expect(composer.startPreview()).toBe(preview); // 幂等
    // rAF 重画：限到 PREVIEW_FPS
    const before = canvases.at(-1)!.calls.length;
    rafCallbacks.shift()?.(1000);
    expect(canvases.at(-1)!.calls.length).toBeGreaterThan(before);
    composer.stop();
    expect(preview!.getTracks().every((track) => (track as unknown as { stopped: boolean }).stopped)).toBe(true);
    expect(composer.grab()).toBeUndefined();
  });
});
