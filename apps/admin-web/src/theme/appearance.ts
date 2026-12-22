/**
 * 外观状态（标准 / 液态玻璃 × 配色）——合并四路输入得出「此刻怎么画」：
 *
 * 1. 配置偏好：配置中心 namespace `appearance`（theme ∈ standard|glass，缺省 glass；enabled=false 等价 standard；
 *    palette = 配色方案 id，缺省 ocean，enabled=false 时照常生效）；设置页刚点选、配置尚未回读时用乐观值（pending）；
 * 2. 桌面壳状态（外观契约 v2）：壳在应用/撤销原生材质后、以及每次页面加载完成后注入
 *    `window.__CPM_SHELL_APPEARANCE__ = {theme, material, titlebarInset, reduceTransparency, appearance, nativeGlass}` 并派发
 *    `cpm-shell-appearance` 事件；material 是此刻实际生效的原生材质（none=没有）；v2 追加的 appearance（壳所知的配色明暗）
 *    只用来核对（与首帧配色冲突时以配置 / 首帧缓存为准并记日志），nativeGlass = 壳此刻开没开 WKWebView 原生玻璃开关（SPI）；
 * 3. 系统偏好：`prefers-reduced-transparency`（或壳报的 reduceTransparency）开启时一律按标准界面渲染；
 * 4. 首帧缓存：上次的解析结果（localStorage，见下）。
 *
 * 结果写到 `<html data-cpm-theme="standard|glass" data-cpm-material="native|css" data-cpm-refraction="on|off"
 * [data-cpm-native-glass="on"]>`（原生玻璃生效时才有）与 CSS 变量 `--cpm-titlebar-inset`；glass.css 只认这几个属性。配色另由首帧脚本写 `data-cpm-palette` / `data-cpm-dark`
 * 与 `--cpm-pal-*`（theme/palettes.ts），页面生命周期内不变。
 *
 * 透明度（appearance.transparency，0＝最实 … 100＝最通透，默认 50 = 改版时的观感）：不是默认值时写 `<html data-cpm-transparency="<0–100>">`
 * 与 `--cpm-glass-transparency`（0–1），默认值什么都不写（theme/transparency.css 只在属性存在时生效，所以默认档与改版前逐像素一致）。
 * 只改透明度、不涉及颜色常量，所以**不重载**：setTransparency 当场改变量 + 首帧缓存 `cpm-harness.transparency.v1`，写配置防抖 400ms；
 * 别处改了配置（配置文件 / 另一个客户端）时 applyAppearanceConfig 就地同步（本页有没写完的改动时以本页为准）。
 *
 * - 首帧：三份缓存都在 localStorage——外观 `cpm-harness.appearance.v1`（APPEARANCE_CACHE_KEY）、配色
 *   `cpm-harness.palette.v1`（PALETTE_CACHE_KEY）与透明度 `cpm-harness.transparency.v1`（TRANSPARENCY_CACHE_KEY）；index.html 的内联脚本在首帧前先按缓存回放，
 *   main.tsx 渲染前 installAppearance() 再按真实输入解析（避免先闪标准界面再切玻璃）；
 * - 切换 = 保存配置后整页重载（颜色常量在模块载入时解析；桌面壳的原生玻璃也要重新解析样式表）：
 *   setTheme / setPalette 写配置 → 确认生效 → 更新首帧缓存 → location.reload()；
 *   配置里的值与此刻页面用的不一致（配置文件改了、别的端改了）时 applyAppearanceConfig 同样更新缓存后重载一次，
 *   sessionStorage 记下这次重载的目标（RELOAD_GUARD_KEY），同一目标短时间内不再重载（缓存写不进 / 壳一直报旧值时防循环，
 *   退回原来的就地切换：风格照切，配色要等下次载入）；
 * - 原生材质承诺：只有壳报的 material ≠ none 才让 html/body 透明（data-cpm-material=native）。
 *   唯一例外是冷启动的「待定窗口」：上次是 native 且壳状态还没到时先沿用 native（壳通常在创建窗口时就已
 *   上好材质，先画不透明背景反而会闪一下），到点（SHELL_PENDING_MS）壳还不报就回落 CSS 背景；
 * - 边缘折射（SVG feDisplacementMap 作 backdrop-filter）只有 Chromium 内核支持：WebKit / Firefox 不支持
 *   `backdrop-filter: url(#…)` 且 `@supports` 会误报，只能按 UA 判定。
 *
 * 纯函数（resolveAppearance / parse* / planConfigReload / isChromiumEngine）在 test/appearance.test.ts 单测。
 */
import { create } from 'zustand';
import { fetchConfigNamespace, updateConfigNamespace } from '../api/admin';
import { queryClient } from '../queryClient';
import {
  DEFAULT_PALETTE_ID,
  ORIGINAL_PALETTE_ID,
  PALETTE_CACHE_KEY,
  PALETTE_STYLE_ATTR,
  activePalette,
  derivePalette,
  getPalette,
  isDarkPalette,
  isPaletteId,
  paletteStyleText,
  serializePalette,
  toCachedPalette,
  type CachedPalette,
  type PaletteId,
} from './palettes';

export type ThemeName = 'standard' | 'glass';
export const THEME_NAMES: readonly ThemeName[] = ['standard', 'glass'];
/** 缺省界面风格：液态玻璃（与 @cpmo/core DEFAULT_APPEARANCE_THEME 一致；设置页可关，回到标准界面）。 */
export const DEFAULT_THEME: ThemeName = 'glass';

/** 原生窗口材质词表（与 admin-server app-info ShellMaterial 同口径）。 */
export const SHELL_MATERIALS = ['liquid-glass', 'vibrancy', 'mica', 'acrylic', 'none'] as const;
export type ShellMaterial = (typeof SHELL_MATERIALS)[number];

/** 壳注入的此刻外观状态（契约 v1 四个字段 + v2 追加的 appearance / nativeGlass；老壳没有 v2 字段）。 */
export interface ShellAppearance {
  /** 壳所知的配置风格（配置未加载时作首选提示）。 */
  theme: ThemeName;
  /** 此刻实际生效的原生材质；none = 没上材质。 */
  material: ShellMaterial;
  /** 顶部要让出的 px（overlay 标题栏；标准为 0）。 */
  titlebarInset: number;
  /** 系统「减少透明度」。 */
  reduceTransparency: boolean;
  /** v2：壳所知的配色明暗（窗口 Aqua / DarkAqua）；null = 老壳没报。只用来核对首帧配色。 */
  appearance: 'light' | 'dark' | null;
  /** v2：壳此刻开着 WKWebView 原生玻璃开关（玻璃档 + macOS 26+ + 没开减少透明度）；老壳 false。 */
  nativeGlass: boolean;
}

/** 配置中心 appearance 面（已生效值）。 */
export interface AppearanceConfig {
  theme: ThemeName;
  enabled: boolean;
  /** 配色；undefined = 接口里没有这个字段（老后端），不据此重载。 */
  palette?: PaletteId;
  /** 透明度（0–100，已夹紧取整）；undefined = 接口里没有这个字段（老后端）或取值不是数值。 */
  transparency?: number;
}

/** localStorage 首帧缓存（上次解析结果）。 */
export interface CachedAppearance {
  v: 1;
  preference: ThemeName;
  theme: ThemeName;
  material: RenderMaterial;
  refraction: boolean;
  titlebarInset: number;
}

export type RenderMaterial = 'native' | 'css';

export interface AppearanceInputs {
  /** 配置（undefined = 尚未加载 / 接口缺席）。 */
  config?: AppearanceConfig;
  /** 设置页乐观值（配置回读确认前）。 */
  pending?: ThemeName;
  /** 壳状态（null = 不在桌面壳里，或壳还没报）。 */
  shell: ShellAppearance | null;
  /** 冷启动待定窗口内（壳状态未到、上次是 native）。 */
  shellPending: boolean;
  cached: CachedAppearance | null;
  /** 系统 prefers-reduced-transparency: reduce。 */
  systemReducedTransparency: boolean;
  /** Chromium 内核（WebView2 / Chrome / Edge）。 */
  chromium: boolean;
  /** 此刻页面在用的配色（首帧脚本摆好的方案；页面生命周期内不变）。缺省 = DEFAULT_PALETTE_ID。 */
  palette?: PaletteId;
  /** 透明度乐观值：setTransparency 刚设、写配置还没确认（防抖中 / 在路上 / 新配置还没回来）。 */
  pendingTransparency?: number;
  /** 透明度首帧缓存（installAppearance 读的上次的值）。 */
  cachedTransparency?: number;
}

export type PreferenceSource = 'pending' | 'config' | 'shell' | 'cache' | 'default';

export interface ResolvedAppearance {
  /** 用户偏好（设置页选中项）。 */
  preference: ThemeName;
  preferenceSource: PreferenceSource;
  /** 此刻渲染的风格（减少透明度时即使偏好 glass 也是 standard）。 */
  theme: ThemeName;
  /** 玻璃背景来源：native = 系统原生材质透出（html/body 透明）；css = 页内 CSS 环境光背景。 */
  material: RenderMaterial;
  /** 壳报的此刻原生材质（null = 不在桌面壳 / 旧壳）。 */
  nativeMaterial: ShellMaterial | null;
  /** 边缘折射（仅 Chromium + glass）。 */
  refraction: boolean;
  /** 顶部让出 px（壳的物理约束，与风格无关）。 */
  titlebarInset: number;
  /** 系统减少透明度（设置页提示「已按标准显示」）。 */
  reducedTransparency: boolean;
  /** 原生玻璃生效：壳开着原生玻璃开关且此刻是玻璃档（写 data-cpm-native-glass="on"；`@supports (-apple-visual-effect: …)` 同时成立）。 */
  nativeGlass: boolean;
  /** 此刻页面在用的配色（两种风格都生效；换配色 = setPalette 整页重载）。 */
  palette: PaletteId;
  /** 暗色方案（antd darkAlgorithm + color-scheme: dark）。 */
  dark: boolean;
  /**
   * 透明度偏好（0–100；乐观值 > 配置 > 首帧缓存 > 默认 50）。只有玻璃档有视觉效果（标准档 / 减少透明度时样式不认它），这里不按风格折算。
   */
  transparency: number;
}

export const APPEARANCE_CACHE_KEY = 'cpm-harness.appearance.v1';
export { PALETTE_CACHE_KEY };
/** 防循环重载标记（sessionStorage）：{ target: '<theme>:<palette>', at }。 */
export const RELOAD_GUARD_KEY = 'cpm-harness.appearance.reload';
/** 同一目标在这段时间内已经重载过一次还不一致 → 不再重载（循环时两次重载相隔只有一两秒）。 */
export const RELOAD_GUARD_MS = 60_000;
export const SHELL_APPEARANCE_EVENT = 'cpm-shell-appearance';
/** 冷启动待定窗口：上次是 native 时，最多等壳这么久（页面加载完成后壳才注入，一般 < 1s）。 */
export const SHELL_PENDING_MS = 2_500;
/** titlebarInset 合理上限（防壳传脏值把页面顶没）。 */
const TITLEBAR_INSET_MAX = 120;
const APPEARANCE_NAMESPACE = 'appearance';

/** 透明度取值（与 @cpmo/core APPEARANCE_TRANSPARENCY_* / DEFAULT_APPEARANCE_TRANSPARENCY 一致，有单测守）：0＝最实，100＝最通透。 */
export const TRANSPARENCY_MIN = 0;
export const TRANSPARENCY_MAX = 100;
/** 默认透明度 = 改版时的观感：theme/transparency.css 以它为不动点（默认值不写属性，样式一条都不匹配）。 */
export const DEFAULT_TRANSPARENCY = 50;
/** 透明度首帧缓存（localStorage）：`{"v":1,"value":<0–100>}`；index.html 的第三段内联脚本读它。 */
export const TRANSPARENCY_CACHE_KEY = 'cpm-harness.transparency.v1';
/** 透明度不是默认值时写到 <html> 的属性（值 = 0–100 整数）；theme/transparency.css 的规则都挂在它下面。 */
export const TRANSPARENCY_ATTR = 'data-cpm-transparency';
/** 与属性同进同退的 CSS 变量（0–1 = 透明度 / 100）。 */
export const TRANSPARENCY_VAR = '--cpm-glass-transparency';
/** 拖动时写配置的防抖（最后一次改动之后这么久才 PUT）。 */
export const TRANSPARENCY_WRITE_DEBOUNCE_MS = 400;

declare global {
  interface Window {
    __CPM_SHELL_APPEARANCE__?: unknown;
  }
}

const isTheme = (value: unknown): value is ThemeName => value === 'standard' || value === 'glass';

/** 透明度规范化（与 @cpmo/core normalizeTransparency 同口径）：有限数值夹到 0–100 并取整；其余回 undefined。 */
export function normalizeTransparency(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(TRANSPARENCY_MAX, Math.max(TRANSPARENCY_MIN, Math.round(value)));
}

/** 透明度首帧缓存 → 值（版本不符 / 脏值回 undefined）。 */
export function parseCachedTransparency(text: string | null): number | undefined {
  if (text === null || text === '') return undefined;
  try {
    const value = JSON.parse(text) as { v?: unknown; value?: unknown } | null;
    return value !== null && typeof value === 'object' && value.v === 1 ? normalizeTransparency(value.value) : undefined;
  } catch {
    return undefined;
  }
}

export function serializeTransparency(value: number): string {
  return JSON.stringify({ v: 1, value });
}

/** 壳注入值 → ShellAppearance（容错：未知材质按 none，inset 取非负整数并封顶，v2 字段缺失按老壳；非对象回 null）。 */
export function parseShellAppearance(raw: unknown): ShellAppearance | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const material = (SHELL_MATERIALS as readonly string[]).includes(value.material as string) ? (value.material as ShellMaterial) : 'none';
  const insetRaw = typeof value.titlebarInset === 'number' && Number.isFinite(value.titlebarInset) ? value.titlebarInset : 0;
  return {
    theme: isTheme(value.theme) ? value.theme : 'standard',
    material,
    titlebarInset: Math.min(TITLEBAR_INSET_MAX, Math.max(0, Math.round(insetRaw))),
    reduceTransparency: value.reduceTransparency === true,
    appearance: value.appearance === 'dark' || value.appearance === 'light' ? value.appearance : null,
    nativeGlass: value.nativeGlass === true,
  };
}

/** 配置描述（GET /config/appearance）→ 已生效值；缺字段 / 非法值按默认（glass / enabled），配色不认识时视为没有。 */
export function parseAppearanceConfig(descriptor: { fields: Array<{ key: string; value: unknown }> } | undefined): AppearanceConfig | undefined {
  if (descriptor === undefined) return undefined;
  const value = (key: string): unknown => descriptor.fields.find((field) => field.key === key)?.value;
  const theme = value('theme');
  const palette = value('palette');
  const transparency = normalizeTransparency(value('transparency'));
  return {
    theme: isTheme(theme) ? theme : DEFAULT_THEME,
    enabled: value('enabled') !== false,
    ...(isPaletteId(palette) ? { palette } : {}),
    ...(transparency !== undefined ? { transparency } : {}),
  };
}

/** localStorage 缓存 → CachedAppearance（版本不符/脏值回 null）。 */
export function parseCachedAppearance(text: string | null): CachedAppearance | null {
  if (text === null || text === '') return null;
  try {
    const value = JSON.parse(text) as Partial<CachedAppearance>;
    if (value.v !== 1 || !isTheme(value.preference) || !isTheme(value.theme)) return null;
    return {
      v: 1,
      preference: value.preference,
      theme: value.theme,
      material: value.material === 'native' ? 'native' : 'css',
      refraction: value.refraction === true,
      titlebarInset: typeof value.titlebarInset === 'number' && value.titlebarInset > 0 ? Math.min(TITLEBAR_INSET_MAX, Math.round(value.titlebarInset)) : 0,
    };
  } catch {
    return null;
  }
}

export function toCachedAppearance(resolved: ResolvedAppearance): CachedAppearance {
  return {
    v: 1,
    preference: resolved.preference,
    theme: resolved.theme,
    material: resolved.material,
    refraction: resolved.refraction,
    titlebarInset: resolved.titlebarInset,
  };
}

/**
 * 合并输入 → 渲染模式。偏好优先级：设置页乐观值 > 配置 > 壳所知 > 首帧缓存 > 缺省（glass）。
 * 减少透明度（系统或壳报）一律 standard；native 只在 glass 且壳报了真实材质时成立（冷启动待定窗口沿用缓存）。
 * 配色原样透传（页面在用的方案；与风格、enabled、减少透明度都无关）。
 */
export function resolveAppearance(inputs: AppearanceInputs): ResolvedAppearance {
  const configured = inputs.config === undefined ? undefined : inputs.config.enabled ? inputs.config.theme : 'standard';
  let preference: ThemeName = DEFAULT_THEME;
  let preferenceSource: PreferenceSource = 'default';
  if (inputs.pending !== undefined) {
    preference = inputs.pending;
    preferenceSource = 'pending';
  } else if (configured !== undefined) {
    preference = configured;
    preferenceSource = 'config';
  } else if (inputs.shell !== null) {
    preference = inputs.shell.theme;
    preferenceSource = 'shell';
  } else if (inputs.cached !== null) {
    preference = inputs.cached.preference;
    preferenceSource = 'cache';
  }
  const reducedTransparency = inputs.systemReducedTransparency || inputs.shell?.reduceTransparency === true;
  const theme: ThemeName = preference === 'glass' && !reducedTransparency ? 'glass' : 'standard';
  const nativeMaterial = inputs.shell?.material ?? null;
  let material: RenderMaterial = 'css';
  if (theme === 'glass') {
    if (inputs.shell !== null) material = inputs.shell.material !== 'none' ? 'native' : 'css';
    else if (inputs.shellPending && inputs.cached?.material === 'native') material = 'native';
  }
  const titlebarInset = inputs.shell !== null ? inputs.shell.titlebarInset : inputs.shellPending ? (inputs.cached?.titlebarInset ?? 0) : 0;
  const palette = inputs.palette ?? DEFAULT_PALETTE_ID;
  return {
    preference,
    preferenceSource,
    theme,
    material,
    nativeMaterial,
    refraction: theme === 'glass' && inputs.chromium,
    titlebarInset,
    reducedTransparency,
    nativeGlass: theme === 'glass' && inputs.shell?.nativeGlass === true,
    palette,
    dark: isDarkPalette(palette),
    transparency: inputs.pendingTransparency ?? inputs.config?.transparency ?? inputs.cachedTransparency ?? DEFAULT_TRANSPARENCY,
  };
}

/** 防循环标记（sessionStorage）。 */
export interface ReloadGuard {
  target: string;
  at: number;
}

export function parseReloadGuard(text: string | null): ReloadGuard | null {
  if (text === null || text === '') return null;
  try {
    const value = JSON.parse(text) as Partial<ReloadGuard> | null;
    return value !== null && typeof value === 'object' && typeof value.target === 'string' && typeof value.at === 'number' ? { target: value.target, at: value.at } : null;
  } catch {
    return null;
  }
}

export interface ConfigReloadPlan {
  /** none = 一致，就地应用；reload = 更新缓存后整页重载；blocked = 同一目标刚重载过仍不一致（防循环），退回就地应用。 */
  action: 'none' | 'reload' | 'blocked';
  /** 这次要达到的「风格:配色」（写进防循环标记）。 */
  target: string;
  /** 不一致的维度（排障 / 日志用）。 */
  reasons: Array<'theme' | 'palette'>;
}

/**
 * 配置到了 / 变了：与此刻页面渲染的是否一致？风格按「应用配置后要渲染的风格」比（减少透明度等其余输入不变），
 * 配色按方案 id 比（配置里没有配色字段时不比）。不一致时看防循环标记：同一目标在 RELOAD_GUARD_MS 内已重载过 → blocked。
 */
export function planConfigReload(input: { current: ResolvedAppearance; next: ResolvedAppearance; configPalette: PaletteId | undefined; guard: ReloadGuard | null; now: number }): ConfigReloadPlan {
  const reasons: ConfigReloadPlan['reasons'] = [];
  if (input.next.theme !== input.current.theme) reasons.push('theme');
  const palette = input.configPalette ?? input.current.palette;
  if (palette !== input.current.palette) reasons.push('palette');
  const target = `${input.next.theme}:${palette}`;
  if (reasons.length === 0) return { action: 'none', target, reasons };
  const recent = input.guard !== null && input.guard.target === target && input.now - input.guard.at >= 0 && input.now - input.guard.at < RELOAD_GUARD_MS;
  return { action: recent ? 'blocked' : 'reload', target, reasons };
}

/** Chromium 内核判定（边缘折射开关）：userAgentData.brands 优先，退回 UA；iOS 上的 Chrome/Edge 是 WebKit。 */
export function isChromiumEngine(nav: { userAgent: string; userAgentData?: { brands?: Array<{ brand: string }> } } | undefined): boolean {
  if (nav === undefined) return false;
  const brands = nav.userAgentData?.brands;
  if (Array.isArray(brands) && brands.some((item) => /Chromium|Google Chrome|Microsoft Edge|HeadlessChrome/.test(item.brand))) return true;
  const ua = nav.userAgent ?? '';
  if (/Firefox\/|\b(CriOS|FxiOS|EdgiOS)\//.test(ua)) return false;
  return /(?:\b|Headless)(?:Chrome|Chromium|Edg)\/\d+/.test(ua);
}

/** 写到 <html>：data-cpm-theme / data-cpm-material / data-cpm-refraction [/ data-cpm-native-glass] + --cpm-titlebar-inset。 */
export function applyAppearanceToElement(root: Pick<HTMLElement, 'setAttribute' | 'removeAttribute' | 'style'>, resolved: ResolvedAppearance): void {
  root.setAttribute('data-cpm-theme', resolved.theme);
  root.setAttribute('data-cpm-material', resolved.material);
  root.setAttribute('data-cpm-refraction', resolved.refraction ? 'on' : 'off');
  if (resolved.nativeGlass) root.setAttribute('data-cpm-native-glass', 'on');
  else root.removeAttribute('data-cpm-native-glass');
  root.style.setProperty('--cpm-titlebar-inset', `${resolved.titlebarInset}px`);
}

/**
 * 透明度写到 <html>：默认值撤掉属性与变量（DOM 与改版前一致，theme/transparency.css 一条都不匹配）；
 * 其余写 data-cpm-transparency="<0–100>" + --cpm-glass-transparency: <0–1>。与 index.html 第三段首帧脚本同口径。
 */
export function applyTransparencyToElement(root: Pick<HTMLElement, 'setAttribute' | 'removeAttribute' | 'style'>, value: number): void {
  const style = root.style as Partial<Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>>;
  if (value === DEFAULT_TRANSPARENCY) {
    root.removeAttribute(TRANSPARENCY_ATTR);
    style.removeProperty?.(TRANSPARENCY_VAR);
    return;
  }
  root.setAttribute(TRANSPARENCY_ATTR, String(value));
  style.setProperty?.(TRANSPARENCY_VAR, String(value / 100));
}

/** 壳报的配色明暗与页面在用的配色冲突（壳还没收到新配置 / 老壳）：以配置 / 首帧缓存为准，只记日志。 */
let shellToneWarned = '';
function checkShellTone(shell: ShellAppearance | null, palette: PaletteId): void {
  if (shell === null || shell.appearance === null) return;
  const dark = isDarkPalette(palette);
  const key = `${shell.appearance}:${palette}`;
  if ((shell.appearance === 'dark') === dark || shellToneWarned === key) return;
  shellToneWarned = key;
  console.warn(`[appearance] 壳报的窗口明暗是 ${shell.appearance}，页面配色 ${palette} 是${dark ? '暗' : '浅'}色：以配置 / 首帧缓存为准`);
}

/**
 * 配色写到文档（与 index.html 首帧脚本同口径）：<style data-cpm-palette-vars> 里的 :root 变量、
 * <html data-cpm-palette / data-cpm-dark> 与 window.__CPM_PALETTE__。installAppearance 用它把首帧缓存校正成本表的派生结果
 * （缓存是旧版本写的也不怕）；内容没变时不动样式表。
 */
export function applyPaletteToDocument(doc: Document, cached: CachedPalette): void {
  const root = doc.documentElement;
  const text = paletteStyleText(cached);
  let style = doc.querySelector<HTMLStyleElement>(`style[${PALETTE_STYLE_ATTR}]`);
  if (style === null) {
    style = doc.createElement('style');
    style.setAttribute(PALETTE_STYLE_ATTR, '');
    (doc.head ?? root).appendChild(style);
  }
  if (style.textContent !== text) style.textContent = text;
  root.setAttribute('data-cpm-palette', cached.id);
  if (cached.dark) root.setAttribute('data-cpm-dark', '');
  else root.removeAttribute('data-cpm-dark');
  (doc.defaultView ?? window).__CPM_PALETTE__ = cached;
}

/** 撤掉首帧写的配色（方案 id 不认识时：JS 常量已按原值走，CSS 也退回原值，两边一致）。 */
function removePaletteFromDocument(doc: Document): void {
  doc.querySelectorAll(`style[${PALETTE_STYLE_ATTR}]`).forEach((node) => node.remove());
  doc.documentElement.removeAttribute('data-cpm-palette');
  doc.documentElement.removeAttribute('data-cpm-dark');
}

// ─── 运行时 store（main.tsx 渲染前 installAppearance；React 经 useAppearance 订阅） ─────────

interface AppearanceStore {
  inputs: AppearanceInputs;
  resolved: ResolvedAppearance;
  patch(next: Partial<AppearanceInputs>): void;
}

const INITIAL_INPUTS: AppearanceInputs = {
  shell: null,
  shellPending: false,
  cached: null,
  systemReducedTransparency: false,
  chromium: false,
};

export const useAppearanceStore = create<AppearanceStore>()((set, get) => ({
  inputs: INITIAL_INPUTS,
  resolved: resolveAppearance(INITIAL_INPUTS),
  patch: (next) => {
    const inputs = { ...get().inputs, ...next };
    set({ inputs, resolved: resolveAppearance(inputs) });
  },
}));

function storage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window[kind];
  } catch {
    return null;
  }
}

function readCache(): CachedAppearance | null {
  try {
    return parseCachedAppearance(storage('localStorage')?.getItem(APPEARANCE_CACHE_KEY) ?? null);
  } catch {
    return null;
  }
}

function writeCache(resolved: ResolvedAppearance): void {
  try {
    storage('localStorage')?.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(toCachedAppearance(resolved)));
  } catch {
    // 隐私模式写不进：只影响下次首帧
  }
}

function readTransparencyCache(): number | undefined {
  try {
    return parseCachedTransparency(storage('localStorage')?.getItem(TRANSPARENCY_CACHE_KEY) ?? null);
  } catch {
    return undefined;
  }
}

function writeTransparencyCache(value: number): void {
  try {
    storage('localStorage')?.setItem(TRANSPARENCY_CACHE_KEY, serializeTransparency(value));
  } catch {
    // 写不进：下次首帧按默认，配置到了就地改回（不重载）
  }
}

function writePaletteCache(id: PaletteId): void {
  try {
    storage('localStorage')?.setItem(PALETTE_CACHE_KEY, serializePalette(derivePalette(getPalette(id))));
  } catch {
    // 写不进：下次首帧用缺省方案，配置到了再重载一次（有防循环）
  }
}

function readReloadGuard(): ReloadGuard | null {
  try {
    return parseReloadGuard(storage('sessionStorage')?.getItem(RELOAD_GUARD_KEY) ?? null);
  } catch {
    return null;
  }
}

function writeReloadGuard(guard: ReloadGuard | null): void {
  try {
    const session = storage('sessionStorage');
    if (guard === null) session?.removeItem(RELOAD_GUARD_KEY);
    else session?.setItem(RELOAD_GUARD_KEY, JSON.stringify(guard));
  } catch {
    // 写不进 sessionStorage：防循环退化为「每次载入最多一次」（applyAppearanceConfig 里的 reloading 标记）
  }
}

function reloadPage(): void {
  window.location.reload();
}

let installed = false;
/** 本页已经发起过重载（等页面卸载期间别再处理配置 / 再发一次）。 */
let reloading = false;

/**
 * main.tsx 在 ReactDOM.render 之前调用：读缓存 + 已存在的壳状态 + 首帧摆好的配色、挂壳事件与系统偏好监听，立即把结果写到 <html>。
 * 之后每次输入变化（配置加载 / 设置页切换 / 壳事件 / 系统偏好）都会重新解析并写回、刷新缓存。
 */
export function installAppearance(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const root = document.documentElement;
  const cached = readCache();
  const shell = parseShellAppearance(window.__CPM_SHELL_APPEARANCE__);
  const transparencyQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-transparency: reduce)') : null;
  // 冷启动待定窗口：上次在壳里用了原生材质或 overlay 标题栏，壳状态没到之前先沿用（到点不报即回落）
  const shellPending = shell === null && cached !== null && (cached.material === 'native' || cached.titlebarInset > 0);
  // 配色：首帧脚本摆好的方案（按本表校正变量并刷新缓存）；没有方案对象 / 不认识 → 页面按原值（陶土）渲染
  const palette = activePalette(window.__CPM_PALETTE__);
  if (palette !== null) {
    applyPaletteToDocument(document, toCachedPalette(palette));
    writePaletteCache(palette.id);
  } else if (window.__CPM_PALETTE__ !== undefined) {
    removePaletteFromDocument(document);
  }
  const store = useAppearanceStore.getState();
  const cachedTransparency = readTransparencyCache();
  store.patch({
    cached,
    shell,
    shellPending,
    systemReducedTransparency: transparencyQuery?.matches === true,
    chromium: isChromiumEngine(window.navigator as Parameters<typeof isChromiumEngine>[0]),
    palette: palette?.id ?? ORIGINAL_PALETTE_ID,
    ...(cachedTransparency !== undefined ? { cachedTransparency } : {}),
  });
  checkShellTone(shell, useAppearanceStore.getState().resolved.palette);

  // 风格 / 材质 与 透明度分开比：拖透明度滑杆时只动 data-cpm-transparency 与变量，不重写其余属性
  let last = '';
  let lastTransparency: number | undefined;
  const sync = (resolved: ResolvedAppearance): void => {
    if (reloading) return;
    const { transparency, ...look } = resolved;
    const key = JSON.stringify(look);
    if (key !== last) {
      last = key;
      applyAppearanceToElement(root, resolved);
      writeCache(resolved);
    }
    if (transparency !== lastTransparency) {
      lastTransparency = transparency;
      applyTransparencyToElement(root, transparency);
      writeTransparencyCache(transparency);
    }
  };
  sync(useAppearanceStore.getState().resolved);
  useAppearanceStore.subscribe((state) => sync(state.resolved));

  window.addEventListener(SHELL_APPEARANCE_EVENT, (event) => {
    const detail = (event as CustomEvent<unknown>).detail ?? window.__CPM_SHELL_APPEARANCE__;
    const next = parseShellAppearance(detail);
    useAppearanceStore.getState().patch({ shell: next, shellPending: false });
    checkShellTone(next, useAppearanceStore.getState().resolved.palette);
  });
  transparencyQuery?.addEventListener?.('change', (event) => {
    useAppearanceStore.getState().patch({ systemReducedTransparency: event.matches });
  });
  // 拖完透明度马上关页 / 刷新：防抖里的那次写入尽量发出去（尽力而为；没发出去的话首帧缓存是新值，配置到了会以配置为准）
  window.addEventListener('pagehide', () => {
    if (transparencyWrite !== null) void flushTransparency().catch(() => undefined);
  });
  if (shellPending) {
    window.setTimeout(() => {
      if (useAppearanceStore.getState().inputs.shellPending) useAppearanceStore.getState().patch({ shellPending: false });
    }, SHELL_PENDING_MS);
  }
}

/**
 * 配置（GET /config/appearance 的解析值）→ store。与此刻页面渲染的风格 / 配色不一致时：先把首帧缓存改成配置的值，
 * 再整页重载一次（返回 true，此时不写 store，免得重载前闪一下就地切换）；防循环挡下时照旧就地应用。
 */
export function applyAppearanceConfig(config: AppearanceConfig | undefined): boolean {
  if (reloading) return true;
  const store = useAppearanceStore.getState();
  // 透明度不重载、就地同步：本页没有没写完的透明度改动时撤掉乐观值，以配置为准（确认了本页的写入 / 别处改了配置）；
  // 有的话（防抖中 / 在路上）以本页为准，等写完、配置缓存失效后的那次回读再对齐
  const settled: Partial<AppearanceInputs> = transparencyWriteActive() ? {} : { pendingTransparency: undefined };
  if (config === undefined || !installed) {
    store.patch({ config, ...(config === undefined ? {} : settled) });
    return false;
  }
  const next = resolveAppearance({ ...store.inputs, ...settled, config });
  const now = Date.now();
  const plan = planConfigReload({ current: store.resolved, next, configPalette: config.palette, guard: readReloadGuard(), now });
  if (plan.action === 'reload') {
    reloading = true;
    writeCache(next);
    writeTransparencyCache(next.transparency);
    if (config.palette !== undefined) writePaletteCache(config.palette);
    writeReloadGuard({ target: plan.target, at: now });
    reloadPage();
    return true;
  }
  if (plan.action === 'none') writeReloadGuard(null);
  else console.warn(`[appearance] 配置（${plan.target}）与页面不一致，刚重载过仍未对上，本次不再重载：${plan.reasons.join('、')}`);
  store.patch({ config, ...settled });
  return false;
}

// ─── 切换（设置页调用；React 之外也能用） ────────────────────────────────────

/** 写入后回读，生效值不是所选（例如被配置文件锁定）时抛出，不更新缓存、不重载。 */
export class AppearanceNotAppliedError extends Error {
  constructor(readonly field: 'theme' | 'palette') {
    super(field === 'theme' ? '界面风格没有生效（可能被配置文件锁定）' : '配色没有生效（可能被配置文件锁定）');
    this.name = 'AppearanceNotAppliedError';
  }
}

async function writeAppearance(values: Record<string, unknown>, field: 'theme' | 'palette', applied: (config: AppearanceConfig) => boolean): Promise<AppearanceConfig> {
  await updateConfigNamespace(APPEARANCE_NAMESPACE, values);
  const fresh = parseAppearanceConfig(await fetchConfigNamespace(APPEARANCE_NAMESPACE));
  if (fresh === undefined || !applied(fresh)) throw new AppearanceNotAppliedError(field);
  return fresh;
}

/** 生效值写进两份首帧缓存后整页重载（重载后首帧就是新外观，配置回读对得上，不会再重载）。 */
function reloadInto(config: AppearanceConfig): void {
  const { inputs } = useAppearanceStore.getState();
  reloading = true;
  const next = resolveAppearance({ ...inputs, config, pending: undefined });
  writeCache(next);
  writeTransparencyCache(next.transparency);
  if (config.palette !== undefined) writePaletteCache(config.palette);
  writeReloadGuard(null);
  reloadPage();
}

/**
 * 切界面风格：写 appearance.theme → 回读确认生效 → 更新首帧缓存 → location.reload()。
 * 「应用外观设置」（enabled）不在这里管：设置页在它关着时先把它打开再调本函数（选 glass 时生效值必须是 glass，否则抛错）。
 */
export async function setTheme(theme: ThemeName): Promise<void> {
  if (!isTheme(theme)) throw new TypeError(`未知界面风格：${String(theme)}`);
  await settleTransparency();
  const config = await writeAppearance({ theme }, 'theme', (fresh) => (fresh.enabled ? fresh.theme : 'standard') === theme);
  reloadInto(config);
}

/** 换配色：写 appearance.palette → 回读确认生效 → 更新首帧缓存 → location.reload()（两种风格都生效）。 */
export async function setPalette(id: string): Promise<void> {
  if (!isPaletteId(id)) throw new TypeError(`未知配色：${id}`);
  await settleTransparency();
  const config = await writeAppearance({ palette: id }, 'palette', (fresh) => fresh.palette === id);
  reloadInto(config);
}

// ─── 透明度（不重载：当场改变量 + 首帧缓存，写配置防抖） ─────────────────────────────

interface TransparencyWrite {
  /** 这次防抖窗口里最后一次设的值（到点写它）。 */
  value: number;
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

/** 防抖窗口里还没发出去的那次写入（同一窗口里的多次 setTransparency 共用它和它的 Promise）。 */
let transparencyWrite: TransparencyWrite | null = null;
let transparencyTimer: ReturnType<typeof setTimeout> | undefined;
/** 已发出、还没回来的写入数。 */
let transparencyInFlight = 0;
/** 正在路上的写入（setTheme / setPalette 重载前等它落库）。 */
let transparencyInFlightPromise: Promise<void> | null = null;

/** 本页有没写完的透明度改动（防抖中 / 在路上）：这时配置里的透明度不覆盖本页。 */
function transparencyWriteActive(): boolean {
  return transparencyWrite !== null || transparencyInFlight > 0;
}

function newTransparencyWrite(value: number): TransparencyWrite {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { value, promise, resolve, reject };
}

/**
 * 设透明度（设置 › 外观的滑杆；React 之外也能用）：
 * 1. 当场生效：<html> 的 data-cpm-transparency / --cpm-glass-transparency、首帧缓存、store（useAppearance().transparency）；
 * 2. 写配置防抖 TRANSPARENCY_WRITE_DEBOUNCE_MS：最后一次改动之后才 PUT appearance.transparency，成功后让配置缓存失效（AppearanceSync 回读对齐）。
 * 返回这次防抖写入的 Promise——同一窗口里的多次调用拿到**同一个** Promise（调用方按对象去重报错）。
 * 写入失败（如被配置文件锁定、接口报错）时 reject，且在没有更新的改动时退回配置里的值。不重载页面。
 */
export function setTransparency(value: number): Promise<void> {
  const normalized = normalizeTransparency(value);
  if (normalized === undefined) return Promise.reject(new TypeError(`透明度不是有效数值：${String(value)}`));
  if (typeof document !== 'undefined') applyTransparencyToElement(document.documentElement, normalized);
  writeTransparencyCache(normalized);
  useAppearanceStore.getState().patch({ pendingTransparency: normalized });
  if (transparencyWrite === null) transparencyWrite = newTransparencyWrite(normalized);
  else transparencyWrite.value = normalized;
  clearTimeout(transparencyTimer);
  transparencyTimer = setTimeout(() => void flushTransparency().catch(() => undefined), TRANSPARENCY_WRITE_DEBOUNCE_MS);
  return transparencyWrite.promise;
}

/** 立刻发出防抖窗口里的那次写入（没有就什么都不做）；返回它的 Promise。 */
export function flushTransparency(): Promise<void> {
  clearTimeout(transparencyTimer);
  transparencyTimer = undefined;
  const write = transparencyWrite;
  if (write === null) return Promise.resolve();
  transparencyWrite = null;
  transparencyInFlight += 1;
  const done = (async () => {
    try {
      await updateConfigNamespace(APPEARANCE_NAMESPACE, { transparency: write.value });
      transparencyInFlight -= 1;
      // 配置缓存失效 → AppearanceSync 回读到新值后撤掉乐观值（回读前本页仍按乐观值画）
      void queryClient.invalidateQueries({ queryKey: ['config', APPEARANCE_NAMESPACE] });
      write.resolve();
    } catch (error) {
      transparencyInFlight -= 1;
      // 没有更新的改动在排队：退回配置里的值（store 同步回 <html> 与首帧缓存）
      if (!transparencyWriteActive()) useAppearanceStore.getState().patch({ pendingTransparency: undefined });
      write.reject(error);
    }
  })();
  // done 不会 reject（上面把错误交给了 write.reject）；最后一次写入落定后清掉登记
  const tracked: Promise<void> = done.then(() => {
    if (transparencyInFlightPromise === tracked) transparencyInFlightPromise = null;
  });
  transparencyInFlightPromise = tracked;
  return write.promise;
}

/** setTheme / setPalette 整页重载之前：把没写完的透明度写进配置（失败不拦切换——滑杆那边会报错）。 */
async function settleTransparency(): Promise<void> {
  if (transparencyWrite !== null) await flushTransparency().catch(() => undefined);
  if (transparencyInFlightPromise !== null) await transparencyInFlightPromise;
}

/** 订阅解析结果（选择器形式避免无关字段变化触发重渲染）。只读：切换用 setTheme / setPalette / setTransparency。 */
export function useAppearance(): ResolvedAppearance;
export function useAppearance<T>(selector: (resolved: ResolvedAppearance) => T): T;
export function useAppearance<T>(selector?: (resolved: ResolvedAppearance) => T): T | ResolvedAppearance {
  return useAppearanceStore((state) => (selector !== undefined ? selector(state.resolved) : state.resolved));
}

/** glass 模式判定（组件里给玻璃专属结构/属性用）。 */
export function useGlass(): boolean {
  return useAppearanceStore((state) => state.resolved.theme === 'glass');
}

/** overlay 标题栏时给顶栏等可拖区域的属性（让出高度为 0 时不加，DOM 与标准一致）。 */
export function useDragRegionProps(): Record<string, string> {
  const inset = useAppearanceStore((state) => state.resolved.titlebarInset);
  return inset > 0 ? { 'data-tauri-drag-region': '' } : {};
}
