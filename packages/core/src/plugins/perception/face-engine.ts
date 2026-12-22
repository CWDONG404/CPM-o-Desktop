/**
 * 人脸引擎：onnxruntime-node + SCRFD-500M（检测+5关键点）+ ArcFace-mbf（嵌入）。
 *
 * 实现思路参考 yakhyo/face-reidentification（重写非照抄）：
 * - SCRFD anchor 解码：3 个 stride(8/16/32) × 每格 2 anchor，输出 9 张量
 *   （scores×3 / bbox×3 / kps×3，按模型输出序），distance2bbox/kps 还原坐标；
 * - 5 点对齐：非反射相似变换（最小二乘闭式解，等价 cv2 estimateAffinePartial2D）
 *   把检出关键点映射到 ArcFace 112×112 参考模板，逆变换双线性采样 warp；
 * - ArcFace-mbf 输出 512 维嵌入，L2 归一化后用 cosine 相似度匹配。
 *
 * sharp 只负责 JPEG 解码与检测输入的等比缩放；warp 用纯 JS 双线性采样
 * （112×112 仅 1.2 万像素，µs 级）。onnxruntime 推理在 ORT 自带线程池，
 * 不阻塞 Node 主线程；native 模块延迟 require——模型缺失时零加载成本。
 *
 * 注意：insightface 权重非商用许可（architecture.md §4 已标注）。
 */

export interface FaceObservation {
  /** 原图坐标系 bbox [x1,y1,x2,y2]。 */
  bbox: [number, number, number, number];
  /** SCRFD 检测分数。 */
  score: number;
  /** L2 归一化后的 512 维嵌入。 */
  embedding: Float32Array;
}

/** 引擎接口：真实引擎 = OnnxFaceEngine；测试注入假引擎回固定嵌入。 */
export interface FaceEngine {
  init(): Promise<void>;
  /** 一帧 JPEG → 全部检出人脸（含嵌入），按检测分数降序。 */
  detectAndEmbed(jpeg: Buffer): Promise<FaceObservation[]>;
  /** 注册照压缩规整（EXIF 摆正 + 长边 ≤1024 + JPEG 重编码）；可选——假引擎不实现则跳过。 */
  normalizeForRegister?(jpeg: Buffer): Promise<{ jpeg: Buffer; width: number; height: number; bytesBefore: number }>;
  dispose(): void;
}

export interface OnnxFaceEngineOptions {
  detModelPath: string;
  recModelPath: string;
  /** SCRFD 检测分数阈值。 */
  detThreshold?: number;
  /** NMS IoU 阈值。 */
  nmsThreshold?: number;
}

const DET_SIZE = 640;
/** 注册照规整：长边压到 1024（检测只吃 640，更大只浪费解码内存）；EXIF 旋转摆正（手机竖拍不摆正检不出脸）。 */
const REGISTER_MAX_EDGE = 1024;
const REGISTER_JPEG_QUALITY = 88;
const DET_STRIDES = [8, 16, 32] as const;
const ANCHORS_PER_CELL = 2;
const REC_SIZE = 112;
const DEFAULT_DET_THRESHOLD = 0.5;
const DEFAULT_NMS_THRESHOLD = 0.4;

/** ArcFace 112×112 对齐模板（左右眼/鼻尖/左右嘴角，insightface 标准值）。 */
const ARCFACE_DST: ReadonlyArray<readonly [number, number]> = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

interface RawImage {
  data: Buffer;
  width: number;
  height: number;
}

interface Detection {
  bbox: [number, number, number, number];
  score: number;
  /** 5 关键点 [x,y]×5（原图坐标系）。 */
  kps: number[];
}

/**
 * 非反射相似变换最小二乘：src→dst 的 [a,-b,tx; b,a,ty]。
 * 闭式解（正规方程消元），n≥2 点即可解。
 */
export function estimateSimilarityTransform(
  src: ReadonlyArray<readonly [number, number]>,
  dst: ReadonlyArray<readonly [number, number]>,
): { a: number; b: number; tx: number; ty: number } {
  const n = src.length;
  let sx = 0;
  let sy = 0;
  let s1 = 0;
  let sxxp = 0;
  let sxyp = 0;
  let sxp = 0;
  let syp = 0;
  for (let i = 0; i < n; i += 1) {
    const [x, y] = src[i] as [number, number];
    const [xp, yp] = dst[i] as [number, number];
    sx += x;
    sy += y;
    s1 += x * x + y * y;
    sxxp += x * xp + y * yp;
    sxyp += x * yp - y * xp;
    sxp += xp;
    syp += yp;
  }
  const denominator = s1 - (sx * sx + sy * sy) / n;
  if (Math.abs(denominator) < 1e-9) {
    return { a: 1, b: 0, tx: 0, ty: 0 };
  }
  const a = (sxxp - (sx * sxp + sy * syp) / n) / denominator;
  const b = (sxyp - (sx * syp - sy * sxp) / n) / denominator;
  const tx = (sxp - a * sx + b * sy) / n;
  const ty = (syp - a * sy - b * sx) / n;
  return { a, b, tx, ty };
}

/** IoU 贪心 NMS（输入已按分数降序）。 */
function nms(detections: Detection[], iouThreshold: number): Detection[] {
  const kept: Detection[] = [];
  for (const det of detections) {
    let suppressed = false;
    for (const other of kept) {
      const x1 = Math.max(det.bbox[0], other.bbox[0]);
      const y1 = Math.max(det.bbox[1], other.bbox[1]);
      const x2 = Math.min(det.bbox[2], other.bbox[2]);
      const y2 = Math.min(det.bbox[3], other.bbox[3]);
      const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
      const areaA = (det.bbox[2] - det.bbox[0]) * (det.bbox[3] - det.bbox[1]);
      const areaB = (other.bbox[2] - other.bbox[0]) * (other.bbox[3] - other.bbox[1]);
      if (inter / (areaA + areaB - inter) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(det);
  }
  return kept;
}

/** cosine 相似度（两侧均已 L2 归一化 → 点积即是）。 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < n; i += 1) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

/** L2 归一化（原地）。 */
export function l2Normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) sum += (vec[i] ?? 0) ** 2;
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < vec.length; i += 1) vec[i] = (vec[i] ?? 0) / norm;
  return vec;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

export class OnnxFaceEngine implements FaceEngine {
  private ort: any;
  private sharp: any;
  private detSession: any;
  private recSession: any;
  private readonly detThreshold: number;
  private readonly nmsThreshold: number;

  constructor(private readonly options: OnnxFaceEngineOptions) {
    this.detThreshold = options.detThreshold ?? DEFAULT_DET_THRESHOLD;
    this.nmsThreshold = options.nmsThreshold ?? DEFAULT_NMS_THRESHOLD;
  }

  /** 加载模型（失败抛错，调用方降级；native 模块此刻才 require）。 */
  async init(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    this.ort = require('onnxruntime-node');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    this.sharp = require('sharp');
    this.detSession = await this.ort.InferenceSession.create(this.options.detModelPath, {
      executionProviders: ['cpu'],
    });
    this.recSession = await this.ort.InferenceSession.create(this.options.recModelPath, {
      executionProviders: ['cpu'],
    });
  }

  dispose(): void {
    this.detSession = undefined;
    this.recSession = undefined;
  }

  async detectAndEmbed(jpeg: Buffer): Promise<FaceObservation[]> {
    if (!this.detSession || !this.recSession) throw new Error('人脸引擎未初始化');
    const image = await this.decode(jpeg);
    const detections = await this.detect(image);
    const observations: FaceObservation[] = [];
    for (const det of detections) {
      const embedding = await this.embed(image, det.kps);
      observations.push({ bbox: det.bbox, score: det.score, embedding });
    }
    return observations;
  }

  /**
   * 注册照压缩规整（任何来源的原图都过一遍）：EXIF 摆正 → 长边 ≤1024 等比缩 → JPEG 重编码。
   * 返回规整后的 JPEG（可直接落库/回传）与解码尺寸。
   */
  async normalizeForRegister(jpeg: Buffer): Promise<{ jpeg: Buffer; width: number; height: number; bytesBefore: number }> {
    const { data, info } = await this.sharp(jpeg)
      .rotate()
      .resize({ width: REGISTER_MAX_EDGE, height: REGISTER_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: REGISTER_JPEG_QUALITY })
      .toBuffer({ resolveWithObject: true });
    return { jpeg: data, width: info.width as number, height: info.height as number, bytesBefore: jpeg.length };
  }

  private async decode(jpeg: Buffer): Promise<RawImage> {
    const { data, info } = await this.sharp(jpeg)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width as number, height: info.height as number };
  }

  // ── SCRFD 检测 ──────────────────────────────────────────────

  private async detect(image: RawImage): Promise<Detection[]> {
    // 等比缩放进 640×640 黑底画布（letterbox 左上对齐，坐标除 scale 还原）
    const scale = Math.min(DET_SIZE / image.width, DET_SIZE / image.height, 1);
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const resized: RawImage =
      scale === 1
        ? image
        : await (async () => {
            const { data, info } = await this.sharp(image.data, {
              raw: { width: image.width, height: image.height, channels: 3 },
            })
              .resize(width, height)
              .raw()
              .toBuffer({ resolveWithObject: true });
            return { data, width: info.width as number, height: info.height as number };
          })();

    // HWC uint8 → CHW float32，(px-127.5)/128，RGB 顺序
    const tensor = new Float32Array(3 * DET_SIZE * DET_SIZE);
    for (let y = 0; y < resized.height; y += 1) {
      for (let x = 0; x < resized.width; x += 1) {
        const src = (y * resized.width + x) * 3;
        const dst = y * DET_SIZE + x;
        for (let c = 0; c < 3; c += 1) {
          tensor[c * DET_SIZE * DET_SIZE + dst] = ((resized.data[src + c] ?? 0) - 127.5) / 128;
        }
      }
    }
    const input = new this.ort.Tensor('float32', tensor, [1, 3, DET_SIZE, DET_SIZE]);
    const inputName = this.detSession.inputNames[0] as string;
    const outputs = await this.detSession.run({ [inputName]: input });
    const outputNames = this.detSession.outputNames as string[];

    // 输出序约定（insightface SCRFD 一致）：[0..2]=scores、[3..5]=bbox、[6..8]=kps
    const detections: Detection[] = [];
    for (let strideIndex = 0; strideIndex < DET_STRIDES.length; strideIndex += 1) {
      const stride = DET_STRIDES[strideIndex] as number;
      const scores = outputs[outputNames[strideIndex] as string].data as Float32Array;
      const bboxes = outputs[outputNames[strideIndex + 3] as string].data as Float32Array;
      const kpss = outputs[outputNames[strideIndex + 6] as string].data as Float32Array;
      const gridSize = DET_SIZE / stride;
      for (let index = 0; index < scores.length; index += 1) {
        const score = scores[index] ?? 0;
        if (score < this.detThreshold) continue;
        const cell = Math.floor(index / ANCHORS_PER_CELL);
        const cx = (cell % gridSize) * stride;
        const cy = Math.floor(cell / gridSize) * stride;
        // distance2bbox：预测为到中心的四向距离（stride 单位）
        const x1 = (cx - (bboxes[index * 4] ?? 0) * stride) / scale;
        const y1 = (cy - (bboxes[index * 4 + 1] ?? 0) * stride) / scale;
        const x2 = (cx + (bboxes[index * 4 + 2] ?? 0) * stride) / scale;
        const y2 = (cy + (bboxes[index * 4 + 3] ?? 0) * stride) / scale;
        // distance2kps：5 点偏移
        const kps: number[] = [];
        for (let k = 0; k < 5; k += 1) {
          kps.push((cx + (kpss[index * 10 + k * 2] ?? 0) * stride) / scale);
          kps.push((cy + (kpss[index * 10 + k * 2 + 1] ?? 0) * stride) / scale);
        }
        detections.push({ bbox: [x1, y1, x2, y2], score, kps });
      }
    }
    detections.sort((a, b) => b.score - a.score);
    return nms(detections, this.nmsThreshold);
  }

  // ── 5 点对齐 + ArcFace 嵌入 ────────────────────────────────

  private async embed(image: RawImage, kps: number[]): Promise<Float32Array> {
    const src: Array<[number, number]> = [];
    for (let k = 0; k < 5; k += 1) src.push([kps[k * 2] ?? 0, kps[k * 2 + 1] ?? 0]);
    const { a, b, tx, ty } = estimateSimilarityTransform(src, ARCFACE_DST);
    // 逆变换（输出像素 → 原图坐标）：A^-1 = A^T/(a²+b²)
    const scaleSq = a * a + b * b || 1;
    const ia = a / scaleSq;
    const ib = b / scaleSq;
    const itx = -(ia * tx + ib * ty);
    const ity = -(-ib * tx + ia * ty);

    // warp：112×112 双线性采样，(px-127.5)/127.5，RGB CHW
    const tensor = new Float32Array(3 * REC_SIZE * REC_SIZE);
    const plane = REC_SIZE * REC_SIZE;
    for (let v = 0; v < REC_SIZE; v += 1) {
      for (let u = 0; u < REC_SIZE; u += 1) {
        const xf = ia * u + ib * v + itx;
        const yf = -ib * u + ia * v + ity;
        const dst = v * REC_SIZE + u;
        for (let c = 0; c < 3; c += 1) {
          tensor[c * plane + dst] = (this.sample(image, xf, yf, c) - 127.5) / 127.5;
        }
      }
    }
    const input = new this.ort.Tensor('float32', tensor, [1, 3, REC_SIZE, REC_SIZE]);
    const inputName = this.recSession.inputNames[0] as string;
    const outputs = await this.recSession.run({ [inputName]: input });
    const outputName = this.recSession.outputNames[0] as string;
    const raw = outputs[outputName].data as Float32Array;
    return l2Normalize(Float32Array.from(raw));
  }

  /** 双线性采样单通道（越界取 0）。 */
  private sample(image: RawImage, x: number, y: number, channel: number): number {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const dx = x - x0;
    const dy = y - y0;
    const at = (px: number, py: number): number => {
      if (px < 0 || py < 0 || px >= image.width || py >= image.height) return 0;
      return image.data[(py * image.width + px) * 3 + channel] ?? 0;
    };
    return (
      at(x0, y0) * (1 - dx) * (1 - dy) +
      at(x0 + 1, y0) * dx * (1 - dy) +
      at(x0, y0 + 1) * (1 - dx) * dy +
      at(x0 + 1, y0 + 1) * dx * dy
    );
  }
}
