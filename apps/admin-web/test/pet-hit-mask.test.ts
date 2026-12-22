/**
 * 桌宠命中 mask 的取样（src/pet/live2d/stage.ts 的 alphaMaskFrom）：
 * 2026-12-21 内测反馈「切换宠物后，宠物就点不到了」的根因是 Wanko（小狗）角色在离屏 RenderTexture 上
 * 渲不出任何像素（实测：主画布正常、离屏全透明），alpha mask 全空 → hitTest 恒 false → 窗口恒穿透，
 * 桌宠点不到、右键也出不来、连切回别的角色都做不到。
 *
 * 这里钉住取样函数的三条判据（WebGL 侧由 stage 自己换通道，不进单测）：
 * - 取到的那一帧必须能分辨「有没有东西」：hits=0 就是空帧，调用方据此换通道 / 回退矩形；
 * - 降采样按块取最大 alpha（给主画布读回用）：细窄边缘不能被平均掉；
 * - 尺寸不合法 / 缓冲长度不够时返回 null，不能当成空帧默默吞掉。
 */
import { describe, expect, it } from 'vitest';
import { alphaMaskFrom, maskDecision } from '../src/pet/live2d/mask';

const THRESHOLD = 24;

/** 造一张 RGBA 缓冲：alpha 由 (x, y) → 0-255 的回调给出。 */
function rgbaOf(width: number, height: number, alphaAt: (x: number, y: number) => number): Uint8Array {
  const buffer = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      buffer[(y * width + x) * 4 + 3] = alphaAt(x, y);
    }
  }
  return buffer;
}

describe('alpha mask 取样', () => {
  it('同分辨率：逐格搬 alpha，hits = 超过阈值的格子数', () => {
    const rgba = rgbaOf(4, 2, (x, y) => (y === 0 && x < 2 ? 255 : 0));
    const mask = alphaMaskFrom(rgba, 4, 2, 4, 2, THRESHOLD);
    expect(mask).not.toBeNull();
    expect([...mask!.data]).toEqual([255, 255, 0, 0, 0, 0, 0, 0]);
    expect(mask!.hits).toBe(2);
  });

  it('全透明的一帧 hits=0（Wanko 在离屏渲出来就是这样）：调用方据此判定取样失败', () => {
    const empty = alphaMaskFrom(rgbaOf(8, 8, () => 0), 8, 8, 8, 8, THRESHOLD);
    expect(empty!.hits).toBe(0);
    // 阈值以下的杂散 alpha 同样不算命中（抗锯齿边缘的极淡像素）
    const faint = alphaMaskFrom(rgbaOf(8, 8, () => THRESHOLD), 8, 8, 8, 8, THRESHOLD);
    expect(faint!.hits).toBe(0);
  });

  it('降采样按块取最大：一根 1px 宽的细边（发丝 / 耳朵尖）缩 4 倍后仍在，平均值会把它抹掉', () => {
    const rgba = rgbaOf(8, 8, (x) => (x === 3 ? 255 : 0));
    const mask = alphaMaskFrom(rgba, 8, 8, 2, 2, THRESHOLD);
    expect(mask!.hits).toBe(2); // 左半边两行都保住了那根细边
    expect(mask!.data[0]).toBe(255);
    expect(mask!.data[1]).toBe(0);
  });

  it('降采样覆盖整张源图，不丢边角：四角各一个点，缩小后四个格子都亮', () => {
    const rgba = rgbaOf(9, 9, (x, y) => ((x === 0 || x === 8) && (y === 0 || y === 8) ? 200 : 0));
    const mask = alphaMaskFrom(rgba, 9, 9, 2, 2, THRESHOLD);
    expect([...mask!.data]).toEqual([200, 200, 200, 200]);
    expect(mask!.hits).toBe(4);
  });

  it('尺寸不合法 / 缓冲长度不够 → null（与「取到了一张空帧」区分开）', () => {
    expect(alphaMaskFrom(new Uint8Array(0), 0, 0, 4, 4, THRESHOLD)).toBeNull();
    expect(alphaMaskFrom(rgbaOf(4, 4, () => 255), 4, 4, 0, 4, THRESHOLD)).toBeNull();
    // 声称 8×8 但只给了 4×4 的数据：不能按残缺缓冲算出一张半截 mask
    expect(alphaMaskFrom(rgbaOf(4, 4, () => 255), 8, 8, 4, 4, THRESHOLD)).toBeNull();
  });
});

describe('取样通道的决策', () => {
  const full = { data: new Uint8Array([255]), hits: 1 };
  const empty = { data: new Uint8Array([0]), hits: 0 };

  it('取到东西就照用（两条通道都是）', () => {
    expect(maskDecision('offscreen', full)).toBe('use');
    expect(maskDecision('screen', full)).toBe('use');
  });

  it('离屏空了 → 换主画布读回（Wanko 这类模型在 RenderTexture 上渲不出像素）', () => {
    expect(maskDecision('offscreen', empty)).toBe('fallback');
    expect(maskDecision('offscreen', null)).toBe('fallback');
  });

  it('主画布读回也空 → 回退矩形，而不是让命中永远不中（那就是整只桌宠点不到）', () => {
    expect(maskDecision('screen', empty)).toBe('rect');
    expect(maskDecision('screen', null)).toBe('rect');
  });
});
