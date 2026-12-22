/**
 * 桌宠命中 mask 的取样（纯函数、零依赖，便于单测；舞台侧用法见 live2d/stage.ts）。
 *
 * 命中判定靠一张低分辨率 alpha mask：桌宠窗口平时是鼠标穿透的，只有光标落在角色轮廓上才临时关掉穿透，
 * 所以「这一帧到底取没取到东西」必须能判出来——取到一张全透明的 mask 和取不到是两码事，
 * 前者会让 hitTest 恒 false、整只桌宠点不到（2026-12-21 Wanko 角色的真实故障）。
 */

/** 一帧 alpha mask：行优先、自上而下的 alpha 值，外加超过阈值的格子数（hits=0 表示这一帧啥也没取到）。 */
export interface AlphaMask {
  data: Uint8Array;
  hits: number;
}

/** mask 的取样通道：offscreen = 模型单独渲进 RenderTexture（默认，开销小）；screen = 读回主画布上一帧。 */
export type MaskSource = 'offscreen' | 'screen';

/**
 * 取样结果 → 下一步怎么办（纯函数，单测钉住）：
 * - use：这一帧有东西，照用；
 * - fallback：离屏通道空了（有的模型在 RenderTexture 上渲不出任何像素，如 Wanko），换主画布读回再试；
 * - rect：两条通道都空，回退包围盒矩形——**不能让命中变成「永远不中」**，那等于桌宠整只点不到。
 */
export function maskDecision(source: MaskSource, sampled: AlphaMask | null): 'use' | 'fallback' | 'rect' {
  if (sampled !== null && sampled.hits > 0) return 'use';
  return source === 'offscreen' ? 'fallback' : 'rect';
}

/**
 * RGBA 像素缓冲 → alpha mask。源尺寸与目标尺寸不同时按块取**最大** alpha
 * （取最大而不是平均：发丝、耳朵尖这种细窄边缘平均下去就没了，命中会漏）。
 * 尺寸不合法或缓冲长度不够时返回 null——与「取到了一张空帧」区分开，调用方据此分别处理。
 */
export function alphaMaskFrom(
  rgba: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  outW: number,
  outH: number,
  threshold: number,
): AlphaMask | null {
  if (srcW < 1 || srcH < 1 || outW < 1 || outH < 1) return null;
  if (rgba.length < srcW * srcH * 4) return null;
  const data = new Uint8Array(outW * outH);
  let hits = 0;
  const stepX = srcW / outW;
  const stepY = srcH / outH;
  for (let y = 0; y < outH; y += 1) {
    const y0 = Math.floor(y * stepY);
    const y1 = Math.max(y0 + 1, Math.min(srcH, Math.ceil((y + 1) * stepY)));
    for (let x = 0; x < outW; x += 1) {
      const x0 = Math.floor(x * stepX);
      const x1 = Math.max(x0 + 1, Math.min(srcW, Math.ceil((x + 1) * stepX)));
      let max = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        const row = sy * srcW;
        for (let sx = x0; sx < x1; sx += 1) {
          const alpha = rgba[(row + sx) * 4 + 3] ?? 0;
          if (alpha > max) max = alpha;
        }
      }
      data[y * outW + x] = max;
      if (max > threshold) hits += 1;
    }
  }
  return { data, hits };
}
