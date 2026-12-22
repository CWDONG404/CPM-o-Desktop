/**
 * 抓帧画布：单路（摄像头 / 屏幕共享）与「屏幕 + 摄像头」合成共用。
 *
 * - 屏幕 + 摄像头：屏幕在左完整保留（不遮挡），右侧加一条宽 = 屏幕宽 × 25% 的黑底栏，摄像头按原比例放栏顶，
 *   图上用白字黑底标「屏幕」「摄像头」。10-12 两轮真机 A/B（内部有记录）：
 *   0.2.21 的画中画（摄像头小窗盖在屏幕右下角）会挡住右下角——报错面板落在那里时模型只能靠猜；等高左右并排给屏幕的像素太少、
 *   不加标签还会认混；画中画上加标签反而把标签当成界面文字。侧栏 + 标签在报错落在右下角时一字不差读对，归属也说得清。
 *   （原生 Retina 屏幕 3456×2234 的 JPEG 每秒几百 KB）。
 * - 延迟：抓帧时直接从源 <video> 画到画布再同步编码（单跳，不经 captureStream 回环）；画布尺寸不变就不重设
 *   （重设 width/height 会重新分配底层缓冲）；alpha:false 省掉透明通道。何时抓由 utils/frameClock 锁在 unit 切点前。
 * - 预览：屏幕 + 摄像头时把同一块画布 captureStream 给预览组件（所见即所发）；页面可见时 rAF 按 PREVIEW_FPS 重画，
 *   后台不重画（没人看），抓帧照常。单路时预览直接用原流，不经画布。
 */

/** 抓帧画布长边上限（像素）。 */
export const FRAME_MAX_LONG_SIDE = 1280;
/** JPEG 质量（与改造前 1fps 抓帧同口径）。 */
export const FRAME_JPEG_QUALITY = 0.7;
/** 摄像头栏宽度占屏幕区宽度的比例（屏幕完整保留，栏加在右侧）。 */
export const CAMERA_COLUMN_RATIO = 0.25;
/** 标签字号占画面高度的比例（缩到模型输入约 616×336 后仍有约 20px 高，读得清）。 */
export const LABEL_HEIGHT_RATIO = 0.06;
/** 图上标签：给模型看的，不随界面语言变（模型以中文为主，10-12 实测用的就是这两个词）。 */
export const SCREEN_LABEL = '屏幕';
export const CAMERA_LABEL = '摄像头';
/** 标签字体（canvas 里按顺序回落；macOS 自带前两个）。 */
const LABEL_FONT_FAMILY = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
/** 合成预览重画帧率上限。 */
export const PREVIEW_FPS = 30;

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Size {
  x: number;
  y: number;
}

/** 源尺寸 → 画布尺寸：等比，长边不超过 maxLongSide，取偶数像素（JPEG 4:2:0 色度块对齐）。 */
export function fitFrameSize(source: Size, maxLongSide: number = FRAME_MAX_LONG_SIDE): Size {
  const longSide = Math.max(source.width, source.height);
  const scale = longSide > maxLongSide ? maxLongSide / longSide : 1;
  const even = (value: number): number => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { width: even(source.width), height: even(source.height) };
}

export interface CompositeLayout {
  canvas: Size;
  /** 屏幕区（左侧，完整保留）。 */
  screen: Rect;
  /** 摄像头栏（右侧，黑底）。 */
  column: Rect;
  /** 摄像头画面（栏顶、标签下方，按原比例；摄像头尺寸未知时按 4:3）。 */
  camera: Rect;
  /** 标签字号与两个标签底框的左上角。 */
  labelSize: number;
  screenLabel: { x: number; y: number };
  cameraLabel: { x: number; y: number };
}

/** 标签底框内边距。 */
export function labelPadding(size: number): number {
  return Math.max(4, Math.round(size / 5));
}

/** 屏幕 + 摄像头的合成布局：屏幕在左完整保留，右侧摄像头栏，整帧长边封顶 maxLongSide。 */
export function compositeLayout(screen: Size, camera: Size, maxLongSide: number = FRAME_MAX_LONG_SIDE): CompositeLayout {
  const canvas = fitFrameSize({ width: screen.width * (1 + CAMERA_COLUMN_RATIO), height: screen.height }, maxLongSide);
  const screenWidth = Math.round(canvas.width / (1 + CAMERA_COLUMN_RATIO));
  const column = { x: screenWidth, y: 0, width: canvas.width - screenWidth, height: canvas.height };
  const labelSize = Math.max(12, Math.round(canvas.height * LABEL_HEIGHT_RATIO));
  const margin = Math.max(4, Math.round(labelSize / 4));
  const cameraY = margin + labelSize + 2 * labelPadding(labelSize) + margin;
  const aspect = camera.width > 0 && camera.height > 0 ? camera.height / camera.width : 3 / 4;
  const cameraHeight = Math.max(2, Math.min(Math.round(column.width * aspect), canvas.height - cameraY));
  const cameraWidth = Math.min(column.width, Math.round(cameraHeight / aspect));
  return {
    canvas,
    screen: { x: 0, y: 0, width: screenWidth, height: canvas.height },
    column,
    camera: { x: column.x + Math.round((column.width - cameraWidth) / 2), y: cameraY, width: cameraWidth, height: cameraHeight },
    labelSize,
    screenLabel: { x: margin, y: margin },
    cameraLabel: { x: column.x + margin, y: margin },
  };
}

/** 白字深灰底的标签（不透明底：半透明在 JPEG 里不稳）。 */
function drawLabel(context: CanvasRenderingContext2D, text: string, at: { x: number; y: number }, size: number): void {
  const pad = labelPadding(size);
  context.font = `${size}px ${LABEL_FONT_FAMILY}`;
  context.textBaseline = 'top';
  const width = context.measureText(text).width;
  context.fillStyle = '#191919';
  context.fillRect(at.x, at.y, Math.ceil(width) + 2 * pad, size + 2 * pad);
  context.fillStyle = '#ffffff';
  context.fillText(text, at.x + pad, at.y + pad);
}

function videoSize(video: HTMLVideoElement): Size {
  return { width: video.videoWidth, height: video.videoHeight };
}

export class FrameComposer {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D | null;
  private preview: MediaStream | null = null;
  private previewRaf: number | undefined;
  private lastPreviewAt = 0;
  private stopped = false;

  /**
   * @param main 主画面（单路 = 摄像头或屏幕；屏幕 + 摄像头 = 屏幕）
   * @param pip 屏幕 + 摄像头时右侧栏里的摄像头（单路省略）
   */
  constructor(
    private readonly main: HTMLVideoElement,
    private readonly pip?: HTMLVideoElement,
  ) {
    this.canvas = document.createElement('canvas');
    this.context = this.canvas.getContext('2d', { alpha: false });
  }

  /** 是否屏幕 + 摄像头合成。 */
  get composite(): boolean {
    return this.pip !== undefined;
  }

  /** 按两路源的当前画面重画一帧（主画面还没出帧 = false）。 */
  draw(): boolean {
    const context = this.context;
    if (context === null || this.stopped) return false;
    const source = videoSize(this.main);
    if (source.width === 0 || source.height === 0) return false;
    const pip = this.pip;
    if (pip === undefined) {
      const size = fitFrameSize(source);
      this.resize(size);
      context.drawImage(this.main, 0, 0, size.width, size.height);
      return true;
    }
    const camera = videoSize(pip);
    const layout = compositeLayout(source, camera);
    this.resize(layout.canvas);
    context.fillStyle = '#000000';
    context.fillRect(layout.column.x, layout.column.y, layout.column.width, layout.column.height);
    context.drawImage(this.main, layout.screen.x, layout.screen.y, layout.screen.width, layout.screen.height);
    // 摄像头还没出帧（刚打开 / 换设备中）：栏里留黑，布局不跳
    if (camera.width > 0 && camera.height > 0) context.drawImage(pip, layout.camera.x, layout.camera.y, layout.camera.width, layout.camera.height);
    drawLabel(context, SCREEN_LABEL, layout.screenLabel, layout.labelSize);
    drawLabel(context, CAMERA_LABEL, layout.cameraLabel, layout.labelSize);
    return true;
  }

  /** 画布尺寸不变就不重设（重设 width/height 会重新分配底层缓冲）。 */
  private resize(size: Size): void {
    if (this.canvas.width !== size.width) this.canvas.width = size.width;
    if (this.canvas.height !== size.height) this.canvas.height = size.height;
  }

    if (!this.draw()) return undefined;
    const comma = dataUrl.indexOf(',');
  }

  /**
   * 屏幕 + 摄像头的预览流（同一块画布的 captureStream；单路或浏览器不支持时 = null，调用方用原流）。
   * 页面可见时按 PREVIEW_FPS 重画，后台停画（抓帧不受影响）。
   */
  startPreview(): MediaStream | null {
    if (this.pip === undefined || this.stopped) return null;
    if (this.preview !== null) return this.preview;
    if (typeof this.canvas.captureStream !== 'function' || typeof requestAnimationFrame !== 'function') return null;
    this.draw();
    this.preview = this.canvas.captureStream(PREVIEW_FPS);
    const minGapMs = 1000 / PREVIEW_FPS;
    const loop = (now: number): void => {
      if (this.stopped) return;
      if (now - this.lastPreviewAt >= minGapMs - 1) {
        this.lastPreviewAt = now;
        this.draw();
      }
      this.previewRaf = requestAnimationFrame(loop);
    };
    this.previewRaf = requestAnimationFrame(loop);
    return this.preview;
  }

  /** 停预览、释放画布（不停源流——源流归调用方）。 */
  stop(): void {
    this.stopped = true;
    if (this.previewRaf !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.previewRaf);
    this.previewRaf = undefined;
    for (const track of this.preview?.getTracks() ?? []) track.stop();
    this.preview = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }
}
