/**
 * 边缘折射滤镜构造（theme/refraction.ts）：sRGB 插值、按尺寸复用、只折边缘一圈、三通道色散；
 * A2 透镜位移场（圆角矩形 / 胶囊）与滤镜标记。
 */
import { describe, expect, it } from 'vitest';
import { capsuleField, displacementMapUri, lensField, lensFilterMarkup, refractionFilterId, refractionFilterMarkup, refractionKey, rimMaskUri, type RefractionSpec } from '../src/theme/refraction';

const spec: RefractionSpec = { width: 316, height: 170, radius: 18, bezel: 9, scale: 12, frost: 12, lensBlur: 2.5 };
const decode = (uri: string): string => decodeURIComponent(uri.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''));

describe('refraction', () => {
  it('同尺寸同参数 → 同 key / 同 id；id 只含安全字符', () => {
    expect(refractionKey(spec)).toBe(refractionKey({ ...spec }));
    expect(refractionKey({ ...spec, width: 317 })).not.toBe(refractionKey(spec));
    expect(refractionFilterId(spec)).toMatch(/^cpm-rf-[a-z0-9-]+$/i);
  });

  it('滤镜：sRGB 插值、用户空间坐标、尺寸与元素一致', () => {
    const markup = refractionFilterMarkup(spec);
    expect(markup).toContain('color-interpolation-filters="sRGB"');
    expect(markup).toContain(`id="${refractionFilterId(spec)}"`);
    expect(markup).toContain('filterUnits="userSpaceOnUse"');
    expect(markup).toContain('width="316" height="170"');
  });

  it('三通道色散：三次位移、幅度递减且从内侧取样（负值）', () => {
    const scales = [...refractionFilterMarkup(spec).matchAll(/feDisplacementMap[^>]*scale="(-?[\d.]+)"/g)].map((match) => Number(match[1]));
    expect(scales).toHaveLength(3);
    expect(scales.every((value) => value < 0)).toBe(true);
    expect(Math.abs(scales[0]!)).toBeGreaterThan(Math.abs(scales[1]!));
    expect(Math.abs(scales[1]!)).toBeGreaterThan(Math.abs(scales[2]!));
  });

  it('位移图中间是中性灰（不位移），只留边缘一圈；遮罩同一圈', () => {
    const map = decode(displacementMapUri(spec));
    expect(map).toContain('fill="rgb(128,128,0)"');
    expect(map).toContain('x="9" y="9" width="298" height="152" rx="9"');
    const rim = decode(rimMaskUri(spec));
    expect(rim).toContain('rx="18"');
    expect(rim).toContain('x="9" y="9" width="298" height="152"');
  });
});

describe('A2 透镜（lensField / capsuleField / lensFilterMarkup）', () => {
  const at = (field: { width: number; data: Uint8ClampedArray }, x: number, y: number): [number, number, number, number] => {
    const i = (y * field.width + x) * 4;
    return [field.data[i]!, field.data[i + 1]!, field.data[i + 2]!, field.data[i + 3]!];
  };

  it('圆角矩形透镜：中心 1:1（128,128），贴边沿外法线向外取样（左边 R<128、右边 R>128、上边 G<128）', () => {
    const field = lensField({ width: 96, height: 32, radius: 16 });
    expect([field.width, field.height]).toEqual([96, 32]);
    expect(field.data).toHaveLength(96 * 32 * 4);
    expect(at(field, 48, 16)).toEqual([128, 128, 128, 255]);
    expect(at(field, 2, 16)[0]).toBeLessThan(128);
    expect(at(field, 93, 16)[0]).toBeGreaterThan(128);
    expect(at(field, 48, 1)[1]).toBeLessThan(128);
    expect(at(field, 48, 30)[1]).toBeGreaterThan(128);
    // scale = 2 × 最大偏移 + 1（向上取整）；贴图编码不溢出
    expect(Number.isInteger(field.scale)).toBe(true);
    expect(field.scale).toBeGreaterThan(1);
  });

  it('外扩 margin：margin 以内的一圈不位移（留给背景滤镜采样透镜外的内容）', () => {
    const field = lensField({ width: 80, height: 50, radius: 15, margin: 10 });
    expect(at(field, 2, 25)).toEqual([128, 128, 128, 255]);
    expect(at(field, 40, 3)).toEqual([128, 128, 128, 255]);
    expect(at(field, 12, 25)[0]).toBeLessThan(128);
  });

  it('胶囊透镜：按 DPR 出图，中线段上 1:1，两端向外，取样点不出盒子（贴边位移收敛）', () => {
    const field = capsuleField({ width: 196, height: 54, dpr: 2 });
    expect([field.width, field.height]).toEqual([392, 108]);
    expect(field.scale).toBeCloseTo(2 * 0.55 * 27, 6);
    expect(at(field, 196, 54)).toEqual([128, 128, 128, 255]);
    expect(at(field, 8, 54)[0]).toBeLessThan(128);
    expect(at(field, 383, 54)[0]).toBeGreaterThan(128);
    // 最外一列：可用空间 ≈ 0，位移被夹到 ~0
    expect(Math.abs(at(field, 0, 54)[0] - 128)).toBeLessThanOrEqual(2);
    expect(capsuleField({ width: 196, height: 54, dpr: 3 }).width).toBe(392);
  });

  it('滤镜标记：sRGB、用户空间、贴图铺满盒子、三通道色散（×0.94 / ×1 / ×1.06）或单次位移', () => {
    const markup = lensFilterMarkup({ id: 'cpm-lens-x', width: 96, height: 32, href: 'data:image/png;base64,AA', scale: 20, blur: 0.5 });
    expect(markup).toContain('id="cpm-lens-x"');
    expect(markup).toContain('color-interpolation-filters="sRGB"');
    expect(markup).toContain('filterUnits="userSpaceOnUse"');
    expect(markup).toContain('preserveAspectRatio="none"');
    expect(markup).toContain('stdDeviation="0.5" edgeMode="duplicate" result="src"');
    const scales = [...markup.matchAll(/feDisplacementMap in="src"[^>]*scale="([\d.]+)"/g)].map((match) => Number(match[1]));
    expect(scales).toEqual([18.8, 20, 21.2]);
    const single = lensFilterMarkup({ id: 'y', width: 10, height: 10, href: 'x', scale: 4, blur: 0, dispersion: false });
    expect(single).toContain('in="SourceGraphic" in2="map" scale="4.00"');
    expect(single).not.toContain('feGaussianBlur');
    expect(single).not.toContain('feColorMatrix');
  });
});
