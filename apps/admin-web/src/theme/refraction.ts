/**
 * 边缘折射（仅 Chromium：backdrop-filter: url(#svg-filter)）——按元素尺寸生成 SVG 滤镜：
 * - 位移图：R 通道左→右、G 通道上→下的线性渐变（位移方向指向外），中间盖一块模糊的中性灰圆角矩形
 *   （128,128 = 不位移），于是只有贴边的一圈（bezel）在「折」；scale 取负 = 从内侧取样，边缘内容向中心收拢；
 * - 轻微色散：R/G/B 三个通道各用略不同的位移幅度再相加；
 * - 中间磨砂、边缘清透：整块先做 frost 模糊，只在边缘那圈叠上折射结果（rim 遮罩）；折射取样前先轻糊一下
 *   （lensBlur），免得背后的细线/小色块在边缘被拉成生硬的色条。
 * `color-interpolation-filters="sRGB"` 必须写：默认 linearRGB 会把 128 的「零位移」换算偏掉，整块发生错位。
 *
 * 纯函数（在 test/refraction.test.ts 单测）；挂载与按尺寸复用在 theme/GlassLayer.tsx。
 * 文件后半是定稿方案 A2 的透镜位移场（玻璃按钮 / 通道胶囊 / 开关 / 分段 / 开始胶囊），由 theme/glassInteractions.ts 与
 * GlassLayer.useCapsuleLens 画成贴图、挂进 <defs>。
 */

export interface RefractionSpec {
  width: number;
  height: number;
  /** 圆角半径（px；圆 = min(w,h)/2）。 */
  radius: number;
  /** 折射带宽度（px）。 */
  bezel: number;
  /** 位移幅度（px，正数；内部按「从内侧取样」取负）。 */
  scale: number;
  /** 中间磨砂模糊（stdDeviation，px）。 */
  frost: number;
  /** 折射带取样前的轻模糊（stdDeviation，px）。 */
  lensBlur: number;
}

/** 同尺寸同参数复用同一个滤镜。 */
export function refractionKey(spec: RefractionSpec): string {
  return `${spec.width}x${spec.height}r${spec.radius}b${spec.bezel}s${spec.scale}f${spec.frost}l${spec.lensBlur}`;
}

export function refractionFilterId(spec: RefractionSpec): string {
  return `cpm-rf-${refractionKey(spec).replace(/[^a-z0-9]/gi, '-')}`;
}

const svgUri = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** 位移图（R=x、G=y；中间中性灰）。 */
export function displacementMapUri({ width: w, height: h, radius, bezel }: RefractionSpec): string {
  const inner = Math.max(0, radius - bezel);
  const blur = Math.max(1, bezel / 2);
  return svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
      '<defs>' +
      '<linearGradient id="x" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#f00"/></linearGradient>' +
      '<linearGradient id="y" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#0f0"/></linearGradient>' +
      `<filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${blur}"/></filter>` +
      '</defs>' +
      `<rect width="${w}" height="${h}" fill="url(#x)"/>` +
      `<rect width="${w}" height="${h}" fill="url(#y)" style="mix-blend-mode:screen"/>` +
      `<rect x="${bezel}" y="${bezel}" width="${Math.max(0, w - 2 * bezel)}" height="${Math.max(0, h - 2 * bezel)}" rx="${inner}" fill="rgb(128,128,0)" filter="url(#b)"/>` +
      '</svg>',
  );
}

/** 边缘遮罩（白色 = 叠折射结果；中间透明 = 只留磨砂）。 */
export function rimMaskUri({ width: w, height: h, radius, bezel }: RefractionSpec): string {
  const inner = Math.max(0, radius - bezel);
  const blur = Math.max(1, bezel / 2);
  return svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
      `<defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${blur}"/></filter>` +
      `<mask id="m"><rect width="${w}" height="${h}" fill="#fff"/><rect x="${bezel}" y="${bezel}" width="${Math.max(0, w - 2 * bezel)}" height="${Math.max(0, h - 2 * bezel)}" rx="${inner}" fill="#000" filter="url(#b)"/></mask></defs>` +
      `<rect width="${w}" height="${h}" rx="${radius}" fill="#fff" mask="url(#m)"/>` +
      '</svg>',
  );
}

const channel = (index: 0 | 1 | 2): string => {
  const rows = ['0 0 0 0 0', '0 0 0 0 0', '0 0 0 0 0'];
  rows[index] = ['1 0 0 0 0', '0 1 0 0 0', '0 0 1 0 0'][index]!;
  return `${rows.join(' ')} 0 0 0 1 0`;
};

/** 完整 <filter> 标记（放进隐藏 <svg><defs>）。 */
export function refractionFilterMarkup(spec: RefractionSpec): string {
  const { width: w, height: h } = spec;
  const id = refractionFilterId(spec);
  const map = displacementMapUri(spec);
  const rim = rimMaskUri(spec);
  const s = -Math.abs(spec.scale);
  const disp = (scale: number, result: string): string =>
    `<feDisplacementMap in="soft" in2="map" scale="${scale.toFixed(2)}" xChannelSelector="R" yChannelSelector="G" result="${result}"/>`;
  return (
    `<filter id="${id}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">` +
    `<feGaussianBlur in="SourceGraphic" stdDeviation="${spec.frost}" edgeMode="duplicate" result="frost"/>` +
    `<feGaussianBlur in="SourceGraphic" stdDeviation="${spec.lensBlur}" edgeMode="duplicate" result="soft"/>` +
    `<feImage href="${map}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>` +
    disp(s, 'dr') +
    disp(s * 0.92, 'dg') +
    disp(s * 0.84, 'db') +
    `<feColorMatrix in="dr" type="matrix" values="${channel(0)}" result="r"/>` +
    `<feColorMatrix in="dg" type="matrix" values="${channel(1)}" result="g"/>` +
    `<feColorMatrix in="db" type="matrix" values="${channel(2)}" result="b"/>` +
    '<feComposite in="r" in2="g" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="rg"/>' +
    '<feComposite in="rg" in2="b" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="lens"/>' +
    `<feImage href="${rim}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="rim"/>` +
    '<feComposite in="lens" in2="rim" operator="in" result="edge"/>' +
    '<feComposite in="edge" in2="frost" operator="over"/>' +
    '</filter>'
  );
}

// ─── A2 透镜（定稿方案 · 液态玻璃按钮）：中心 1:1、贴边一圈沿外法线向外取样（越靠边越压缩）+ RGB 三通道色散 ────────────
// 口径见 docs/liquid-glass-demo/reference/SPEC.md §1.2.2 / §1.5.1，与演示台 a2-glass.js / a2-mic.js 逐像素一致：
// - lensField：盒子内缩 margin 的圆角矩形（玻璃按钮 / 通道胶囊 / 开关圆钮 / 分段滑块与拖动透镜）。R = 形状短边一半，
//   ρ = 1 − d/R（d = 到形状边缘的距离），偏移 = k·R·ρ²；margin = 0（元素自身当透镜：Chromium 的背景滤镜只看得到元素自身范围、
//   越界按镜像取样）时把采样点夹在元素边缘内 0.5px，最外一圈自然呈镜像（正好对上 SPEC 的「最外沿反向」）；
// - capsuleField：胶囊（到中线段的距离）/ 圆（到圆心），ρ = d/R，偏移 = 0.55·R·ρ²，按 devicePixelRatio（≤ 2）出图；
//   取样点（含色散最大的 ×1.06）不许出滤镜盒子，否则贴边会被三个通道撕出一圈彩边。
// 编码：R = 0.5 + dx/S、G = 0.5 + dy/S（S = feDisplacementMap 的 scale），B = 128，A = 255。
// 位移场是纯计算（test/refraction.test.ts 单测）；画成 PNG、挂进 <defs> 在 theme/glassInteractions.ts / GlassLayer.tsx。

export interface DisplacementField {
  /** 贴图像素尺寸（capsuleField 按 DPR 放大过）。 */
  width: number;
  height: number;
  /** RGBA 字节，长度 = width × height × 4。 */
  data: Uint8ClampedArray;
  /** feDisplacementMap 的 scale（px）。 */
  scale: number;
}

export interface LensFieldSpec {
  width: number;
  height: number;
  /** 形状圆角（px；超过短边一半按胶囊）。 */
  radius: number;
  /** 盒子比透镜外扩的一圈（px；0 = 元素自身当透镜）。 */
  margin?: number;
  /** 边缘压缩强度（偏移 = k·R·ρ²）。 */
  k?: number;
}

const encodeChannel = (offset: number, scale: number): number => Math.round(255 * (0.5 + offset / scale));

/** 圆角矩形透镜的位移场（a2-glass 口径）。 */
export function lensField(spec: LensFieldSpec): DisplacementField {
  const W = Math.max(2, Math.round(spec.width));
  const H = Math.max(2, Math.round(spec.height));
  const margin = spec.margin ?? 0;
  const k = spec.k ?? 0.55;
  const sw = W - 2 * margin;
  const sh = H - 2 * margin;
  const r = Math.max(1, Math.min(spec.radius, sw / 2, sh / 2));
  const R = Math.min(sw, sh) / 2;
  const cx = W / 2;
  const cy = H / 2;
  const hx = sw / 2 - r;
  const hy = sh / 2 - r;
  const ox = new Float32Array(W * H);
  const oy = new Float32Array(W * H);
  let max = 0.5;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const px = x + 0.5 - cx;
      const py = y + 0.5 - cy;
      // 圆角矩形 SDF：q = |p| − (半宽 − r, 半高 − r)；dist = 到边缘的距离（内部为正）
      const qx = Math.abs(px) - hx;
      const qy = Math.abs(py) - hy;
      let nx: number;
      let ny: number;
      let dist: number;
      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy);
        dist = r - len;
        nx = (Math.sign(px) * qx) / len;
        ny = (Math.sign(py) * qy) / len;
      } else if (qx > qy) {
        dist = r - qx;
        nx = Math.sign(px);
        ny = 0;
      } else {
        dist = r - qy;
        nx = 0;
        ny = Math.sign(py);
      }
      if (dist <= 0) continue;
      const rho = Math.min(1, Math.max(0, 1 - dist / R));
      let m = k * R * rho * rho;
      if (margin === 0) m = Math.min(m, Math.max(0, dist - 0.5) * 0.96);
      const i = y * W + x;
      ox[i] = nx * m;
      oy[i] = ny * m;
      if (m > max) max = m;
    }
  }
  const scale = Math.ceil(max * 2 + 1);
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = encodeChannel(ox[i]!, scale);
    data[i * 4 + 1] = encodeChannel(oy[i]!, scale);
    data[i * 4 + 2] = 128;
    data[i * 4 + 3] = 255;
  }
  return { width: W, height: H, data, scale };
}

export interface CapsuleFieldSpec {
  /** 滤镜盒子（px）。 */
  width: number;
  height: number;
  /** 玻璃形状（居中于盒子里；缺省 = 盒子）。 */
  shapeWidth?: number;
  shapeHeight?: number;
  /** 圆（到圆心的距离）；缺省胶囊（到中线段的距离）。 */
  circle?: boolean;
  /** devicePixelRatio（夹在 1–2）。 */
  dpr?: number;
}

/** 胶囊 / 圆透镜的位移场（a2-mic 口径：开始按钮）。 */
export function capsuleField(spec: CapsuleFieldSpec): DisplacementField {
  const w = spec.width;
  const h = spec.height;
  const sw = spec.shapeWidth ?? w;
  const sh = spec.shapeHeight ?? h;
  const dpr = Math.min(2, Math.max(1, spec.dpr ?? 1));
  const W = Math.max(1, Math.round(w * dpr));
  const H = Math.max(1, Math.round(h * dpr));
  const R = Math.min(sw, sh) / 2;
  const x0 = (w - sw) / 2;
  const A = 0.55;
  const S = 2 * A * R;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let j = 0; j < H; j += 1) {
    const y = (j + 0.5) / dpr;
    for (let i = 0; i < W; i += 1) {
      const x = (i + 0.5) / dpr;
      const qx = spec.circle === true ? w / 2 : Math.min(Math.max(x, x0 + R), x0 + sw - R);
      const qy = h / 2;
      const vx = x - qx;
      const vy = y - qy;
      const dist = Math.hypot(vx, vy);
      const rho = dist / R;
      let red = 128;
      let green = 128;
      if (rho <= 1 && dist > 1e-6) {
        const nx = vx / dist;
        const ny = vy / dist;
        let offset = A * R * rho * rho;
        const room = Math.min(
          Math.abs(nx) > 1e-6 ? (nx > 0 ? w - 0.75 - x : x - 0.75) / Math.abs(nx) : Infinity,
          Math.abs(ny) > 1e-6 ? (ny > 0 ? h - 0.75 - y : y - 0.75) / Math.abs(ny) : Infinity,
        );
        offset = Math.max(0, Math.min(offset, room / 1.06));
        red = encodeChannel(offset * nx, S);
        green = encodeChannel(offset * ny, S);
      }
      const k = (j * W + i) * 4;
      data[k] = red;
      data[k + 1] = green;
      data[k + 2] = 128;
      data[k + 3] = 255;
    }
  }
  return { width: W, height: H, data, scale: S };
}

export interface LensFilterSpec {
  id: string;
  /** 滤镜盒子（CSS px；贴图按 preserveAspectRatio=none 铺满）。 */
  width: number;
  height: number;
  /** 位移贴图（PNG data URL）。 */
  href: string;
  scale: number;
  /** 取样前的轻模糊（stdDeviation；0 = 不糊）。 */
  blur?: number;
  /** RGB 三通道色散（×0.94 / ×1 / ×1.06）；false = 单次位移。 */
  dispersion?: boolean;
}

/** A2 透镜滤镜标记（放进隐藏 <svg><defs>）。 */
export function lensFilterMarkup(spec: LensFilterSpec): string {
  const { id, width: w, height: h, href, scale } = spec;
  const blur = spec.blur ?? 0.5;
  const input = blur > 0 ? 'src' : 'SourceGraphic';
  const disp = (k: number, result: string): string =>
    `<feDisplacementMap in="${input}" in2="map" scale="${(scale * k).toFixed(2)}" xChannelSelector="R" yChannelSelector="G" result="${result}"/>`;
  const body =
    spec.dispersion === false
      ? disp(1, 'd')
      : disp(0.94, 'dr') +
        disp(1, 'dg') +
        disp(1.06, 'db') +
        `<feColorMatrix in="dr" type="matrix" values="${channel(0)}" result="r"/>` +
        `<feColorMatrix in="dg" type="matrix" values="${channel(1)}" result="g"/>` +
        `<feColorMatrix in="db" type="matrix" values="${channel(2)}" result="b"/>` +
        '<feComposite in="r" in2="g" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="rg"/>' +
        '<feComposite in="rg" in2="b" operator="arithmetic" k1="0" k2="1" k3="1" k4="0"/>';
  return (
    `<filter id="${id}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">` +
    `<feImage href="${href}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>` +
    (blur > 0 ? `<feGaussianBlur in="SourceGraphic" stdDeviation="${blur}" edgeMode="duplicate" result="src"/>` : '') +
    body +
    '</filter>'
  );
}
