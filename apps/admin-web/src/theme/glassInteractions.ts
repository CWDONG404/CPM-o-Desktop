/**
 * 液态玻璃（定稿方案 A2）的交互运行时——只做 CSS 做不到的几件事，只在玻璃档装（theme/GlassLayer.tsx 按 theme 装卸），可反复 install / dispose：
 *
 * 1. 指针坐标：给指针下那一个玻璃控件写 --mx / --my（px）——glass.css / glass-a2.css 据此移动镜面光斑、近指针的亮边弧、对侧焦散，
 *    按下时从按压点铺开柔光。一个 pointermove，rAF 节流（每帧至多处理一次）。
 * 2. Chromium 透镜（<html data-cpm-refraction="on">，appearance.ts 按 UA 判定）：按控件实际尺寸生成位移贴图（refraction.ts 的纯函数），
 *    按尺寸缓存成 <filter>：悬停的玻璃按钮 / 通道胶囊写 --a2-rf；按住的开关写 --a2-rf-knob；滑动中的分段滑块写 --a2-rf-thumb；
 *    分段拖动透镜写 --a2-rf-lens。容器（语音栏 / 会话舱 / 弹层 / 表格…）里的按钮不起透镜（不玻璃叠玻璃，表格里几十个按钮不起背景滤镜）。
 *    开始胶囊的透镜由 StartPage 经 GlassLayer 的 useCapsuleLens 挂（capsuleLens 在这里生成）。
 *    WebKit（Mac App / Safari）与壳原生玻璃（CSS.supports('-apple-visual-effect')）下不折射——那里 data-cpm-refraction=off。
 * 3. 分段控件的交互透镜：按住并横向拖动 > 3px（Mac 口径：单击只让滑块滑过去）时浮起一颗更大的水滴透镜（1.22× 轨道高），跟手，
 *    松手落到指针下那一格、缩回格子大小再淡出。Chromium 用真折射看底下的标签；WebKit 在奶白透镜里放一份标签副本；
 *    原生玻璃可用时透镜直接是系统 Clear 材质（样式在 glass-a2.css 第 13 节），不放副本。
 *
 * 纪律：监听一律 passive（捕获阶段）；没有常驻 rAF / 定时器——pointermove 每帧至多处理一次，拖动透镜只在按住期间逐帧跟手，
 * 松手后一次性的 360ms 收尾；非玻璃档（<html data-cpm-theme≠glass>）什么都不做；「减少动态效果」时不做拖动透镜。
 * 环境（window / document）可注入，test/glass-interactions.test.ts 用假对象测装卸。
 */
import { capsuleField, lensField, lensFilterMarkup, type DisplacementField } from './refraction';

/** 写 --mx / --my 的元素：antd 按钮 + 自绘玻璃控件（.cpm-lg-hl）+ A2 补的玻璃控件。 */
export const POINTER_TRACKED = [
  '.ant-btn',
  '.cpm-lg-hl',
  '.cpm-channel-toggle',
  '.cpm-side-nav',
  '.cpm-side-row',
  '.cpm-seg-btn',
  '.cpm-settings-nav-item',
  '.cpm-settings-nav-on',
  '.cpm-settings-tab-item',
  '.ant-segmented-item',
  '.ant-switch',
  '.ant-radio-button-wrapper',
].join(', ');
/** 悬停时挂透镜的控件（Chromium）。 */
export const LENS_TARGETS = '.ant-btn.ant-btn-variant-outlined, .ant-btn.ant-btn-variant-dashed, .ant-btn.ant-btn-variant-text, .cpm-channel-toggle';
/** 这些容器本身已是玻璃（或是表格 / 深色视频画面）：里面的按钮不再单独起透镜。 */
export const NO_LENS =
  '.cpm-voicebar, .cpm-dock-bar, .cpm-dock-panel, .cpm-prompt-card, .ant-modal-content, .ant-drawer-content, .ant-popover-inner, .ant-dropdown, .ant-notification-notice, .ant-message-notice-content, .ant-table, .cpm-task-card, .cpm-video-window';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DRAG_SLOP = 3;
const LENS_MARGIN = 10;
const SETTLE_MS = 360;

/** 事件目标 → 元素（按能力认：跨 realm / 单测的假元素也认）。 */
const asElement = (target: EventTarget | null): Element | null =>
  target !== null && typeof (target as Partial<Element>).closest === 'function' ? (target as Element) : null;

export interface GlassInteractionsEnv {
  win: Window;
  doc: Document;
}

export interface GlassStats {
  filters: number;
  maps: number;
  moves: number;
  flushes: number;
  dragFrames: number;
}

/** 位移场 → PNG data URL（canvas 取不到 2D 上下文时 null）。 */
export function displacementDataUrl(doc: Document, field: DisplacementField): string | null {
  const canvas = doc.createElement('canvas');
  canvas.width = field.width;
  canvas.height = field.height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  const image = ctx.createImageData(field.width, field.height);
  image.data.set(field.data);
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}

/** 开始胶囊的透镜滤镜（id + 标记；同尺寸同 DPR 同 key）。 */
export function capsuleLens(doc: Document, width: number, height: number, dpr: number): { key: string; id: string; markup: string } | null {
  const w = Math.round(width);
  const h = Math.round(height);
  if (w < 8 || h < 8) return null;
  const ratio = Math.min(2, Math.max(1, dpr || 1));
  const key = `cap-${w}x${h}-d${ratio}`;
  const field = capsuleField({ width: w, height: h, dpr: ratio });
  const href = displacementDataUrl(doc, field);
  if (href === null) return null;
  const id = `cpm-mic-lens-${key.replace(/[^a-z0-9]/gi, '-')}`;
  return { key, id, markup: lensFilterMarkup({ id, width: w, height: h, href, scale: field.scale, blur: 0.5 }) };
}

interface DragState {
  seg: Element;
  group: Element;
  items: Element[];
  lens: HTMLElement;
  copy: HTMLElement | null;
  lensW: number;
  lensH: number;
  pointerId: number;
  startX: number;
  moved: boolean;
  raf: number;
  x: number;
  target: Element | null;
}

let current: { token: symbol; dispose: () => void } | null = null;

/**
 * 装上交互（玻璃档才调用）。再次调用会先卸掉上一份；返回的 dispose 只对自己那一份生效（旧的 dispose 调了也不碰新的）。
 */
export function installGlassInteractions(env: Partial<GlassInteractionsEnv> = {}): () => void {
  const win = env.win ?? window;
  const doc = env.doc ?? win.document;
  current?.dispose();
  const token = Symbol('glass-interactions');
  const instance = create(win, doc);
  current = { token, dispose: instance.dispose };
  return () => {
    if (current?.token !== token) return;
    current = null;
    instance.dispose();
  };
}

/** 调试 / 单测：此刻装着的那一份的统计（没装 = null）。 */
export function glassInteractionStats(): GlassStats | null {
  return lastStats;
}
let lastStats: GlassStats | null = null;

function create(win: Window, doc: Document): { dispose: () => void } {
  const root = doc.documentElement;
  const stats: GlassStats = { filters: 0, maps: 0, moves: 0, flushes: 0, dragFrames: 0 };
  lastStats = stats;
  const reducedMotion = typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const isGlass = (): boolean => root.getAttribute('data-cpm-theme') === 'glass';
  const refractionOn = (): boolean => isGlass() && root.getAttribute('data-cpm-refraction') === 'on';
  const css = (win as unknown as { CSS?: { supports?: (property: string, value: string) => boolean } }).CSS;
  const nativeGlass = typeof css?.supports === 'function' && css.supports('-apple-visual-effect', '-apple-system-glass-material');
  const px = (value: string): number => {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) ? n : 0;
  };

  // ─── 1. 指针坐标（rAF 节流：每帧至多一次；只写指针下那一个控件） ─────────────────────────
  let frame = 0;
  let lastMove: PointerEvent | null = null;
  const flushMove = (): void => {
    frame = 0;
    const event = lastMove;
    lastMove = null;
    const target = event === null ? null : asElement(event.target);
    if (event === null || target === null) return;
    stats.flushes += 1;
    const el = target.closest(POINTER_TRACKED) as HTMLElement | null;
    if (el === null) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${Math.round(event.clientX - rect.left)}px`);
    el.style.setProperty('--my', `${Math.round(event.clientY - rect.top)}px`);
  };

  // ─── 2. 透镜滤镜工厂（按尺寸缓存；只在要用时建隐藏 <svg>） ────────────────────────────────
  let defs: SVGDefsElement | null = null;
  const cache = new Map<string, string>();
  const ensureDefs = (): SVGDefsElement => {
    if (defs !== null && defs.isConnected) return defs;
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('data-cpm-lens-defs', '');
    svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    defs = doc.createElementNS(SVG_NS, 'defs') as SVGDefsElement;
    svg.appendChild(defs);
    (doc.body ?? root).appendChild(svg);
    return defs;
  };
  /** 取（或生成）一个透镜滤镜，返回 `url(#id)`；太小或画不出贴图时 null。 */
  const lensFilter = (width: number, height: number, opts: { radius?: number; margin?: number; k?: number; blur?: number; dispersion?: boolean }): string | null => {
    const W = Math.round(width);
    const H = Math.round(height);
    if (W < 8 || H < 8) return null;
    const radius = Math.round(opts.radius ?? Math.min(W, H) / 2);
    const margin = Math.round(opts.margin ?? 0);
    const k = opts.k ?? 0.55;
    const blur = opts.blur ?? 0.5;
    const dispersion = opts.dispersion !== false;
    const key = `${W}x${H}r${radius}m${margin}k${k}b${blur}${dispersion ? 'd' : ''}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const field = lensField({ width: W, height: H, radius, margin, k });
    const href = displacementDataUrl(doc, field);
    if (href === null) return null;
    stats.maps += 1;
    const id = `cpm-lens-${key.replace(/[^a-z0-9]/gi, '-')}`;
    const holder = doc.createElementNS(SVG_NS, 'g');
    holder.innerHTML = lensFilterMarkup({ id, width: W, height: H, href, scale: field.scale, blur, dispersion });
    const filter = holder.firstChild;
    if (filter === null) return null;
    ensureDefs().appendChild(filter);
    const value = `url(#${id})`;
    cache.set(key, value);
    stats.filters = cache.size;
    return value;
  };

  /** 悬停的按钮 / 胶囊：按它此刻的尺寸挂透镜（缓存命中就只是写一个变量）。 */
  const lensForControl = (el: HTMLElement): void => {
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const radius = Math.min(px(win.getComputedStyle(el).borderTopLeftRadius), h / 2, w / 2);
    const value = lensFilter(w, h, { radius, k: 0.55, blur: 0.5 });
    if (value !== null && el.style.getPropertyValue('--a2-rf') !== value) el.style.setProperty('--a2-rf', value);
  };
  const onOver = (event: PointerEvent): void => {
    const target = asElement(event.target);
    if (!refractionOn() || target === null) return;
    const el = target.closest(LENS_TARGETS) as HTMLElement | null;
    if (el === null || el.closest(NO_LENS) !== null) return;
    lensForControl(el);
  };

  // ─── 3. 开关圆钮透镜：按住时圆钮长成透明胶囊（尺寸由 glass-a2.css 的 --a2-knob-grow-x / -y 给出） ─────────
  const knobLens = (sw: HTMLElement): void => {
    const handle = sw.querySelector<HTMLElement>('.ant-switch-handle');
    if (handle === null) return;
    const cs = win.getComputedStyle(sw);
    const w = handle.offsetWidth + 2 * px(cs.getPropertyValue('--a2-knob-grow-x'));
    const h = handle.offsetHeight + 2 * px(cs.getPropertyValue('--a2-knob-grow-y'));
    const value = lensFilter(w, h, { radius: h / 2, k: 0.55, blur: 0.4 });
    if (value !== null) sw.style.setProperty('--a2-rf-knob', value);
  };

  // ─── 4. 分段控件：滑块滑动时的透镜 + 按住 / 拖动时的交互透镜 ─────────────────────────────
  const thumbLens = (seg: HTMLElement, item: HTMLElement | null): void => {
    if (!refractionOn() || item === null) return;
    const value = lensFilter(item.offsetWidth, item.offsetHeight, { radius: item.offsetHeight / 2, k: 0.55, blur: 0.4 });
    if (value !== null) seg.style.setProperty('--a2-rf-thumb', value);
  };

  let drag: DragState | null = null;
  /** 按下了分段控件但还没拖动（透镜只在拖动时出现）。 */
  let pending: { seg: HTMLElement; pointerId: number; x: number } | null = null;
  const settleTimers = new Set<number>();

  const placeLens = (clientX: number): void => {
    const d = drag;
    if (d === null) return;
    stats.dragFrames += 1;
    const gr = d.group.getBoundingClientRect();
    const half = d.lensW / 2;
    const cx = Math.min(gr.width - half * 0.7, Math.max(half * 0.7, clientX - gr.left));
    const left = cx - half - LENS_MARGIN;
    const top = gr.height / 2 - d.lensH / 2 - LENS_MARGIN;
    d.lens.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
    if (d.copy !== null) {
      // 副本与原标签对齐：副本坐标系 = 分段组坐标系，原点是透镜盒左上角 (left, top)
      d.copy.style.transform = `translate(${(-left).toFixed(1)}px, ${(-top).toFixed(1)}px)`;
      d.copy.style.transformOrigin = `${cx.toFixed(1)}px ${(gr.height / 2).toFixed(1)}px`;
    }
    let target: Element | null = null;
    for (const item of d.items) {
      const r = item.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right) target = item;
    }
    d.target = target;
  };

  const dragStart = (p: { seg: HTMLElement; pointerId: number; x: number }): void => {
    const seg = p.seg;
    const group = seg.querySelector('.ant-segmented-group');
    const items = group === null ? [] : [...group.querySelectorAll(':scope > .ant-segmented-item')];
    const selected = group?.querySelector(':scope > .ant-segmented-item-selected') ?? null;
    if (group === null || items.length < 2 || selected === null) return;
    const groupRect = group.getBoundingClientRect();
    const selRect = selected.getBoundingClientRect();
    // 交互态尺寸（SPEC §1.3）：相对静止滑块约 1.4×、相对轨道高 1.22×——宽 +30%、高 = 轨道高 × 1.22
    const lensH = Math.round(seg.getBoundingClientRect().height * 1.22);
    const lensW = Math.round(Math.max(selRect.width * 1.3, lensH * 1.6));
    // 结构：外壳（定位 / 缩放，不设透明度——透明度 < 1 会让里面的背景滤镜看不到底下）
    //   └ .cpm-seg-lens-glass：盒子比透镜外扩 LENS_MARGIN、clip-path 回胶囊——背景滤镜能采到透镜外面的内容
    //   └ .cpm-seg-lens-rim：透镜本体大小，倒角环 / 暗边 / 焦散 / 投影
    const lens = doc.createElement('div');
    lens.className = 'cpm-seg-lens';
    lens.setAttribute('aria-hidden', 'true');
    const W = lensW + 2 * LENS_MARGIN;
    const H = lensH + 2 * LENS_MARGIN;
    lens.style.width = `${W}px`;
    lens.style.height = `${H}px`;
    lens.style.setProperty('--a2-lens-m', `${LENS_MARGIN}px`);
    lens.style.setProperty('--a2-lens-r', `${lensH / 2}px`);
    const glass = doc.createElement('div');
    glass.className = 'cpm-seg-lens-glass';
    const rim = doc.createElement('div');
    rim.className = 'cpm-seg-lens-rim';
    lens.appendChild(glass);
    lens.appendChild(rim);
    let copy: HTMLElement | null = null;
    if (refractionOn()) {
      const value = lensFilter(W, H, { radius: lensH / 2, margin: LENS_MARGIN, k: 0.55, blur: 0.3 });
      if (value !== null) glass.style.setProperty('--a2-rf-lens', value);
    } else if (!nativeGlass) {
      // WebKit：透镜里放一份底下标签的副本（与原标签逐像素对齐，随透镜移动反向平移）
      copy = doc.createElement('div');
      copy.className = 'cpm-seg-lens-copy';
      for (const item of items) {
        const label = item.querySelector('.ant-segmented-item-label');
        if (label === null) continue;
        const r = item.getBoundingClientRect();
        const clone = label.cloneNode(true) as HTMLElement;
        clone.removeAttribute('title');
        clone.style.cssText = `position:absolute;left:${r.left - groupRect.left}px;top:${r.top - groupRect.top}px;width:${r.width}px;height:${r.height}px;margin:0`;
        if (item.classList.contains('ant-segmented-item-selected')) clone.setAttribute('data-selected', '');
        copy.appendChild(clone);
      }
      copy.style.width = `${groupRect.width}px`;
      copy.style.height = `${groupRect.height}px`;
      glass.appendChild(copy);
    }
    group.appendChild(lens);
    seg.setAttribute('data-cpm-seg-lens', 'on');
    drag = { seg, group, items, lens, copy, lensW, lensH, pointerId: p.pointerId, startX: p.x, moved: true, raf: 0, x: p.x, target: null };
    placeLens(p.x);
    // 下一帧再加「长大」类：先在原位出现，再鼓起来
    win.requestAnimationFrame(() => {
      if (drag !== null && drag.lens === lens) lens.classList.add('is-up');
    });
  };

  const dragMove = (event: PointerEvent): void => {
    const d = drag;
    if (d === null || event.pointerId !== d.pointerId) return;
    d.x = event.clientX;
    if (Math.abs(event.clientX - d.startX) > DRAG_SLOP) d.moved = true;
    if (d.raf === 0) {
      d.raf = win.requestAnimationFrame(() => {
        if (drag === null) return;
        drag.raf = 0;
        placeLens(drag.x);
      });
    }
  };

  const dragEnd = (event: PointerEvent | null, cancelled: boolean): void => {
    const d = drag;
    if (d === null || (event !== null && event.pointerId !== d.pointerId)) return;
    drag = null;
    if (d.raf !== 0) win.cancelAnimationFrame(d.raf);
    // 拖过格子：松手落到指针下那一格（原地松手时 antd 自己的点击会选中，不重复触发）
    if (!cancelled && d.moved && d.target !== null && !d.target.classList.contains('ant-segmented-item-selected')) {
      d.target.querySelector('input')?.click();
    }
    // 收回：透镜滑到落点那一格、缩回格子大小、淡出（antd 自己的滑块动画这段时间藏起来）
    const lens = d.lens;
    const final = d.target ?? d.group.querySelector(':scope > .ant-segmented-item-selected');
    if (final !== null) {
      const gr = d.group.getBoundingClientRect();
      const r = final.getBoundingClientRect();
      const left = r.left - gr.left + r.width / 2 - d.lensW / 2 - LENS_MARGIN;
      const top = gr.height / 2 - d.lensH / 2 - LENS_MARGIN;
      lens.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
      lens.style.setProperty('--a2-settle-sx', (r.width / d.lensW).toFixed(3));
      lens.style.setProperty('--a2-settle-sy', (r.height / d.lensH).toFixed(3));
      if (d.copy !== null) d.copy.style.transform = `translate(${(-left).toFixed(1)}px, ${(-top).toFixed(1)}px)`;
    }
    lens.classList.remove('is-up');
    lens.classList.add('is-down');
    d.seg.setAttribute('data-cpm-seg-lens', 'settle');
    const seg = d.seg;
    const timer = win.setTimeout(() => {
      settleTimers.delete(timer);
      lens.remove();
      if (seg.getAttribute('data-cpm-seg-lens') === 'settle' && drag?.seg !== seg) seg.removeAttribute('data-cpm-seg-lens');
    }, SETTLE_MS);
    settleTimers.add(timer);
  };

  // ─── 5. 事件 ───────────────────────────────────────────────────────────────
  const onMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch' || !isGlass()) return;
    stats.moves += 1;
    if (pending !== null && drag === null && event.pointerId === pending.pointerId && Math.abs(event.clientX - pending.x) > DRAG_SLOP) {
      const p = pending;
      pending = null;
      dragStart(p);
    }
    if (drag !== null) {
      dragMove(event);
      return;
    }
    lastMove = event;
    if (frame === 0) frame = win.requestAnimationFrame(flushMove);
  };
  const onDown = (event: PointerEvent): void => {
    const target = asElement(event.target);
    if (!isGlass() || event.button !== 0 || target === null) return;
    const sw = target.closest<HTMLElement>('.ant-switch');
    if (sw !== null) {
      if (refractionOn()) knobLens(sw);
      return;
    }
    const seg = target.closest<HTMLElement>('.ant-segmented');
    if (seg !== null && !seg.classList.contains('ant-segmented-disabled')) {
      thumbLens(seg, target.closest<HTMLElement>('.ant-segmented-item'));
      if (reducedMotion?.matches !== true) pending = { seg, pointerId: event.pointerId, x: event.clientX };
    }
  };
  const onUp = (event: PointerEvent): void => {
    pending = null;
    if (drag !== null) dragEnd(event, false);
  };
  const onCancel = (event: PointerEvent): void => {
    pending = null;
    if (drag !== null) dragEnd(event, true);
  };

  const options: AddEventListenerOptions = { passive: true, capture: true };
  win.addEventListener('pointermove', onMove, options);
  win.addEventListener('pointerover', onOver, options);
  win.addEventListener('pointerdown', onDown, options);
  win.addEventListener('pointerup', onUp, options);
  win.addEventListener('pointercancel', onCancel, options);

  return {
    dispose: () => {
      win.removeEventListener('pointermove', onMove, options);
      win.removeEventListener('pointerover', onOver, options);
      win.removeEventListener('pointerdown', onDown, options);
      win.removeEventListener('pointerup', onUp, options);
      win.removeEventListener('pointercancel', onCancel, options);
      if (frame !== 0) win.cancelAnimationFrame(frame);
      frame = 0;
      lastMove = null;
      pending = null;
      if (drag !== null) dragEnd(null, true);
      for (const timer of settleTimers) win.clearTimeout(timer);
      settleTimers.clear();
      for (const lens of doc.querySelectorAll('.cpm-seg-lens')) lens.remove();
      for (const seg of doc.querySelectorAll('[data-cpm-seg-lens]')) seg.removeAttribute('data-cpm-seg-lens');
      defs?.closest('svg')?.remove();
      defs = null;
      cache.clear();
      if (lastStats === stats) lastStats = null;
    },
  };
}
