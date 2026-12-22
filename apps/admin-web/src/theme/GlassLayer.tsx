/**
 * 玻璃模式的全局挂件（标准界面且无 overlay 标题栏时渲染 null，DOM 与原来一致）：
 * - 顶部让出区的拖动条（titlebarInset > 0，桌面壳 overlay 标题栏；与风格无关）；
 * - 玻璃档的交互运行时（theme/glassInteractions.ts：指针光坐标、Chromium 透镜、分段 / 开关的按住透镜）：只在玻璃档装，切走即卸；
 * - 边缘折射滤镜（仅 Chromium）：useRefraction（方案 A 的面板折射）/ useCapsuleLens（开始胶囊的凸面透镜）按元素尺寸登记，
 *   这里统一渲染进一个隐藏 <svg><defs>。
 *
 * 样式表顺序也由这里定：index.css → glass.css（方案 A）→ glass-a2.css（定稿 A2）→ palettes.css（配色）→ transparency.css（透明度）。
 * 本模块比 main.tsx 自己的 `import './index.css' / './theme/glass.css'` 先求值（main 先 import 了 App 与本模块），ES 模块只求值一次，
 * 所以按这里的先后进页面；A2 与配色必须排在 A 之后（同优先级时后者赢），透明度排最后（它按原规则的原优先级覆盖、靠排在后面取胜）。
 * 都只在 <html data-cpm-theme="glass"> 下生效（index.css 除外，它是全局基线）；transparency.css 另要 data-cpm-transparency（非默认值）。
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import '../index.css';
import './glass.css';
import './glass-a2.css';
import './palettes.css';
import './transparency.css';
import { capsuleLens, installGlassInteractions } from './glassInteractions';
import { refractionFilterId, refractionFilterMarkup, refractionKey, type RefractionSpec } from './refraction';
import { useAppearance } from './appearance';

// ─── 滤镜登记表（同 key 复用，引用计数） ─────────────────────────────────

interface FilterEntry {
  count: number;
  markup: string;
}
const filters = new Map<string, FilterEntry>();
const listeners = new Set<() => void>();
let markupSnapshot = '';

function emit(): void {
  markupSnapshot = [...filters.values()].map((entry) => entry.markup).join('');
  for (const listener of listeners) listener();
}

function acquire(key: string, build: () => string): string {
  const entry = filters.get(key);
  if (entry !== undefined) entry.count += 1;
  else {
    filters.set(key, { count: 1, markup: build() });
    emit();
  }
  return key;
}

function release(key: string): void {
  const entry = filters.get(key);
  if (entry === undefined) return;
  entry.count -= 1;
  if (entry.count <= 0) {
    filters.delete(key);
    emit();
  }
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export interface RefractionOptions {
  /** 'circle' = 圆；数字 = 圆角半径 px。 */
  shape: 'circle' | number;
  bezel: number;
  scale: number;
  frost: number;
  lensBlur: number;
}

/**
 * 给元素挂边缘折射（仅 data-cpm-refraction=on 时生效）：返回回调 ref（元素挂载/卸载都能跟上）；
 * 尺寸变化（ResizeObserver）才重建滤镜；元素上写 data-cpm-refract + --cpm-refract-filter，glass.css 据此拼 backdrop-filter。
 */
export function useRefraction(options: RefractionOptions): (el: HTMLElement | null) => void {
  const on = useAppearance((resolved) => resolved.refraction);
  const [el, setEl] = useState<HTMLElement | null>(null);
  const { shape, bezel, scale, frost, lensBlur } = options;
  useEffect(() => {
    if (!on || el === null || typeof ResizeObserver === 'undefined') return undefined;
    let key: string | null = null;
    const update = (): void => {
      const width = Math.round(el.offsetWidth);
      const height = Math.round(el.offsetHeight);
      if (width < 8 || height < 8) return;
      const half = Math.floor(Math.min(width, height) / 2);
      const spec: RefractionSpec = { width, height, radius: shape === 'circle' ? half : Math.min(shape, half), bezel, scale, frost, lensBlur };
      const next = refractionKey(spec);
      if (next === key) return;
      if (key !== null) release(key);
      key = acquire(next, () => refractionFilterMarkup(spec));
      el.style.setProperty('--cpm-refract-filter', `url(#${refractionFilterId(spec)})`);
      el.setAttribute('data-cpm-refract', '');
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    return () => {
      observer.disconnect();
      if (key !== null) release(key);
      el.style.removeProperty('--cpm-refract-filter');
      el.removeAttribute('data-cpm-refract');
    };
  }, [on, el, shape, bezel, scale, frost, lensBlur]);
  return setEl;
}

/**
 * 开始胶囊的凸面透镜（仅 Chromium + 玻璃档）：按胶囊此刻的尺寸与 DPR 生成位移滤镜，写到元素的 --cpm-mic-lens 并标 data-cpm-lens；
 * glass-a2.css 只在悬停 / 按下时把它拼进 backdrop-filter（静止 0 层）。尺寸变化（换语言、字体载入）由 ResizeObserver 跟上。
 */
export function useCapsuleLens(): (el: HTMLElement | null) => void {
  const on = useAppearance((resolved) => resolved.refraction);
  const [el, setEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!on || el === null || typeof ResizeObserver === 'undefined') return undefined;
    let key: string | null = null;
    const update = (): void => {
      const lens = capsuleLens(el.ownerDocument, el.offsetWidth, el.offsetHeight, window.devicePixelRatio);
      if (lens === null || lens.key === key) return;
      if (key !== null) release(key);
      key = acquire(lens.key, () => lens.markup);
      el.style.setProperty('--cpm-mic-lens', `url(#${lens.id})`);
      el.setAttribute('data-cpm-lens', '');
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    return () => {
      observer.disconnect();
      if (key !== null) release(key);
      el.style.removeProperty('--cpm-mic-lens');
      el.removeAttribute('data-cpm-lens');
    };
  }, [on, el]);
  return setEl;
}

function RefractionDefs() {
  const markup = useSyncExternalStore(subscribe, () => markupSnapshot);
  if (markup === '') return null;
  return (
    <svg aria-hidden="true" focusable="false" width="0" height="0" style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden', pointerEvents: 'none' }}>
      <defs dangerouslySetInnerHTML={{ __html: markup }} />
    </svg>
  );
}

export function GlassLayer() {
  const glass = useAppearance((resolved) => resolved.theme === 'glass');
  const refraction = useAppearance((resolved) => resolved.refraction);
  const inset = useAppearance((resolved) => resolved.titlebarInset);
  // 玻璃档的交互运行时：只在玻璃档装，切回标准档（或卸载）即卸，不留监听
  useEffect(() => (glass ? installGlassInteractions() : undefined), [glass]);
  if (!glass && inset === 0) return null;
  return (
    <>
      {inset > 0 && <div className="cpm-titlebar-drag" data-tauri-drag-region="" aria-hidden />}
      {refraction && <RefractionDefs />}
    </>
  );
}
