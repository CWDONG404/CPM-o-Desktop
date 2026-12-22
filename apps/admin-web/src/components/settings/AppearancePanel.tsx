/**
 * 设置 › 外观（深链 /settings?g=appearance）：
 * - 界面风格：两张选项卡片——液态玻璃（默认；观感更好，占用更多 GPU / 电量）/ 标准（关闭液态玻璃，资源占用更低）。
 *   卡片里是 CSS 画的迷你预览，按当前配色上色（标准档预览也跟配色变）；点选 = setTheme（写 appearance.theme → 更新首帧缓存 → 整页重载）。
 * - 配色：方案卡网格（色块 + 名称 + 一句话；暗色 / 渐变角标；当前项描边 + 对勾），点选 = setPalette（同样整页重载），两种风格都生效。
 * - 「当前效果」与本机能上的原生材质（macOS 原生 Liquid Glass / 原生毛玻璃 / Windows Mica / 浏览器 CSS 绘制）；
 *   系统「减少透明度」开启时提示已按标准显示；「应用外观设置」关闭时提示并可一键启用。
 * - 透明度：滑杆（更实 ↔ 更通透）+「恢复默认」，拖动 = setTransparency（当场改 CSS 变量与首帧缓存、写配置防抖，不重载）；
 *   只在液态玻璃档可调，标准档 / 系统减少透明度时灰掉并说明原因；说明文案按材质分（桌面透出 / 浏览器里只调卡片与面板）。
 * - 配置文件写了 theme / palette / transparency（或关掉了 enabled）时对应区只读，并显示 fileLockHint（指明文件）。
 *
 * 结构：AppearancePanel（接 hooks 与写入）→ AppearancePanelView（纯 props、无 hooks，单测直接渲染 / 调用）——卡片形态，安装引导的外观步在用。
 * 设置弹窗「外观」组用的是行形态 AppearanceRows → AppearanceRowsView（文件末尾；用户反馈 10-10：一行显示、名称在前、长说明进右侧解释面板）：
 * 界面风格一行 Segmented、「应用外观设置」关着时一行一键启用、透明度一行 200px 滑杆（只在液态玻璃档出）、配色一行色块组。两种形态共用 useAppearanceController。
 * 文案全部来自 m.settings.appearance（六语）；样式只用 token 与稳定类名（cpm-card / cpm-appearance-* / cpm-palette-*），
 * 玻璃档外观由玻璃样式统一处理。预览只用静态渐变与半透明色块（不用 backdrop-filter），标准界面下也不额外耗资源。
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Alert, Button, Segmented, Slider, Tooltip, message } from 'antd';
import { CheckCircleFilled, CheckOutlined, ExclamationCircleOutlined, LoadingOutlined, LockOutlined } from '@ant-design/icons';
import { updateConfigNamespace } from '../../api/admin';
import { useSettingsHelp, type SettingsHelpEntry } from '../../store/settingsHelp';
import { SettingRow } from './compact/SettingRow';
import { useFocusFlash } from './compact/useFocusFlash';
import { useAppInfo } from '../../desktop/useAppInfo';
import { useConfig } from '../../hooks/useConfig';
import { useMessages, type Messages } from '../../i18n/messages';
import {
  DEFAULT_TRANSPARENCY,
  TRANSPARENCY_MAX,
  TRANSPARENCY_MIN,
  normalizeTransparency,
  setPalette,
  setTheme,
  setTransparency,
  useAppearance,
  type ShellMaterial,
  type ThemeName,
} from '../../theme/appearance';
import { DEFAULT_PALETTE_ID, PALETTES } from '../../theme/palettes';
import {
  ACCENT,
  ACCENT_SOFT_BG,
  BG_CONTAINER,
  BG_CONTAINER_RAW,
  BG_LAYOUT,
  BG_LAYOUT_RAW,
  BORDER_SUBTLE,
  BORDER_SUBTLE_RAW,
  SURFACE_SUBTLE_RAW,
  TEXT_PRIMARY,
  TEXT_PRIMARY_RAW,
  TEXT_SECONDARY,
} from '../../theme/tokens';
import type { ConfigNamespaceDescriptor } from '../../types/api';
import { fileLockHint } from '../ConfigForm';

export type AppearanceText = Messages['settings']['appearance'];

const APPEARANCE_NAMESPACE = 'appearance';
/** 写入成功后页面应当马上重载；万一没重载（例如取值未变被短路），过这么久撤掉「即将刷新」状态。 */
const PENDING_RESET_MS = 10_000;

// ─── 纯函数：当前效果 / 本机能力 / 配色卡数据 / 配置解析 ─────────────────────────────

/** 「当前效果」需要的解析结果字段（useAppearance() 的返回值满足它）。 */
export interface AppearanceEffectInput {
  preference: ThemeName;
  theme: ThemeName;
  material: 'native' | 'css';
  nativeMaterial: ShellMaterial | null;
  refraction: boolean;
  reducedTransparency: boolean;
  /** 壳正在用系统原生 Liquid Glass 画按钮（玻璃档 + macOS 26+ + 没开减少透明度；旧壳 / 浏览器没有）。 */
  nativeGlass?: boolean;
  /** 透明度偏好（0–100，含拖动中的乐观值；useAppearance() 有，老调用方没传时按配置 / 默认）。 */
  transparency?: number;
}

const MATERIAL_TEXT_KEYS: Record<Exclude<ShellMaterial, 'none'>, keyof AppearanceText['materials']> = {
  'liquid-glass': 'liquidGlass',
  vibrancy: 'vibrancy',
  mica: 'mica',
  acrylic: 'acrylic',
};

/** 原生材质名（壳报了未知材质时回落「系统原生材质」）。 */
function materialLabel(material: Exclude<ShellMaterial, 'none'>, text: AppearanceText): string {
  const key = MATERIAL_TEXT_KEYS[material] as keyof AppearanceText['materials'] | undefined;
  return (key !== undefined ? text.materials[key] : undefined) ?? text.effectNative;
}

/** 此刻实际效果一句话（设置页「当前效果」）。 */
export function describeAppearance(resolved: AppearanceEffectInput, text: AppearanceText): string {
  if (resolved.theme !== 'glass') {
    return resolved.preference === 'glass' && resolved.reducedTransparency ? text.effectStandardReduced : text.effectStandard;
  }
  if (resolved.material === 'native') {
    return resolved.nativeMaterial !== null && resolved.nativeMaterial !== 'none' ? materialLabel(resolved.nativeMaterial, text) : text.effectNative;
  }
  if (resolved.nativeMaterial === 'none') return text.effectCssFallback;
  return resolved.refraction ? text.effectCssRefraction : text.effectCss;
}

/** 本机能上的原生材质（/app/info.shell；浏览器 / 旧壳为 undefined → 不显示）。 */
export function describeCapability(material: ShellMaterial | undefined, text: AppearanceText): string | undefined {
  if (material === undefined) return undefined;
  return material === 'none' ? text.capabilityNone : text.capability(materialLabel(material, text));
}

/** 液态玻璃档下按钮的画法（标准档没有玻璃按钮 → undefined 不显示）。 */
export function describeButtons(resolved: Pick<AppearanceEffectInput, 'theme' | 'nativeGlass'>, text: AppearanceText): string | undefined {
  if (resolved.theme !== 'glass') return undefined;
  return resolved.nativeGlass === true ? text.buttonsNative : text.buttonsCss;
}

/** 保存失败的提示（setTheme / setPalette 回读发现没生效时给本语言的原因，其余用错误原文）。 */
export function describeSaveError(error: unknown, text: AppearanceText): string {
  if (error instanceof Error && error.name === 'AppearanceNotAppliedError') return text.saveFailed(text.notApplied);
  return text.saveFailed(error instanceof Error ? error.message : String(error));
}

/** 配色方案里面板用到的字段（theme/palettes.ts 的 PaletteDef 满足它）。 */
export interface PaletteLike {
  id: string;
  dark?: boolean;
  swatches: readonly string[];
  accentGradient?: string | null;
  /** 中文兜底名称 / 说明（文案包缺这一套时用）。 */
  name?: string;
  desc?: string;
}

export interface PaletteCardInfo {
  id: string;
  name: string;
  description: string;
  swatches: readonly string[];
  dark: boolean;
  /** 多彩方案（主操作 / 选中态用渐变）。 */
  gradient: boolean;
  /** 多彩方案的强调渐变（色块第一格画它）；纯色方案为 null。 */
  accentGradient: string | null;
  isDefault: boolean;
}

/** 方案表 + 文案 → 配色卡（名称 / 说明按 id 取当前语言；文案包没有的方案回落方案自带的中文，再回落 id）。 */
export function buildPaletteCards(palettes: readonly PaletteLike[], text: AppearanceText, defaultId: string): PaletteCardInfo[] {
  const copy = text.palettes as Record<string, { name: string; description: string } | undefined>;
  return palettes.map((palette) => {
    const gradient = typeof palette.accentGradient === 'string' && palette.accentGradient.trim() !== '' ? palette.accentGradient.trim() : null;
    return {
      id: palette.id,
      name: copy[palette.id]?.name ?? palette.name ?? palette.id,
      description: copy[palette.id]?.description ?? palette.desc ?? '',
      swatches: palette.swatches,
      dark: palette.dark === true,
      gradient: gradient !== null,
      accentGradient: gradient,
      isDefault: palette.id === defaultId,
    };
  });
}

export type PaletteBadgeKey = 'default' | 'dark' | 'gradient';

/** 配色卡角标：默认 / 暗色 / 渐变（按这个顺序）。 */
export function paletteBadges(card: PaletteCardInfo, text: AppearanceText): Array<{ key: PaletteBadgeKey; label: string }> {
  const badges: Array<{ key: PaletteBadgeKey; label: string }> = [];
  if (card.isDefault) badges.push({ key: 'default', label: text.defaultBadge });
  if (card.dark) badges.push({ key: 'dark', label: text.darkBadge });
  if (card.gradient) badges.push({ key: 'gradient', label: text.gradientBadge });
  return badges;
}

/** 配置描述里 appearance 面的当前值（未加载时 undefined；enabled 缺省视为开）。 */
export interface AppearanceConfigValues {
  theme: ThemeName | undefined;
  palette: string | undefined;
  enabled: boolean;
  /** 透明度（已夹紧取整；老后端没有这个字段 / 取值不是数值时 undefined）。 */
  transparency: number | undefined;
}

export function readAppearanceConfig(descriptor: Pick<ConfigNamespaceDescriptor, 'fields'> | undefined): AppearanceConfigValues | undefined {
  if (descriptor === undefined) return undefined;
  const value = (key: string): unknown => descriptor.fields.find((field) => field.key === key)?.value;
  const theme = value('theme');
  const palette = value('palette');
  return {
    theme: theme === 'glass' || theme === 'standard' ? theme : undefined,
    palette: typeof palette === 'string' && palette !== '' ? palette : undefined,
    enabled: value('enabled') !== false,
    transparency: normalizeTransparency(value('transparency')),
  };
}

/** 透明度区能不能调：on = 可调；standard = 标准界面（不透明，灰掉）；reduced = 选了液态玻璃但系统开了「减少透明度」（灰掉）。 */
export type TransparencyAvailability = 'on' | 'standard' | 'reduced';

/** 透明度区的视图数据（buildAppearanceViewModel 给；AppearancePanelView 的 transparency）。 */
export interface TransparencyViewModel {
  /** 此刻的值（0–100；拖动中是乐观值）。 */
  value: number;
  /** 默认值（「恢复默认」与「（默认）」字样）。 */
  defaultValue: number;
  availability: TransparencyAvailability;
  /** 一句话说明：按材质分——窗口透出桌面（原生材质）/ 只调卡片与面板（浏览器、没有原生材质）；都提醒越通透越难读。 */
  hint: string;
  /** 只读原因（配置文件提供了 transparency）。 */
  lock?: string;
}

/**
 * 透明度区的视图数据：值优先按解析结果（含拖动中的乐观值），再按配置、默认；标准档 / 减少透明度时不可调；
 * 说明按此刻的材质（native = 窗口透出桌面；css = 浏览器 / 没有原生材质，只调卡片与面板）。
 */
export function describeTransparency(input: {
  resolved: Pick<AppearanceEffectInput, 'material' | 'reducedTransparency' | 'transparency'>;
  selectedTheme: ThemeName;
  enabled: boolean;
  configValue: number | undefined;
  lock: string | undefined;
  text: AppearanceText;
}): TransparencyViewModel {
  const { resolved, text } = input;
  const glassChosen = input.enabled && input.selectedTheme === 'glass';
  const availability: TransparencyAvailability = !glassChosen ? 'standard' : resolved.reducedTransparency ? 'reduced' : 'on';
  return {
    value: normalizeTransparency(resolved.transparency) ?? input.configValue ?? DEFAULT_TRANSPARENCY,
    defaultValue: DEFAULT_TRANSPARENCY,
    availability,
    hint: resolved.material === 'native' ? text.transparencyHintNative : text.transparencyHintCss,
    ...(input.lock !== undefined ? { lock: input.lock } : {}),
  };
}

// ─── 纯函数：点选动作（写入交给 setTheme / setPalette；单测注入假实现） ─────────────────

export type PendingChoice = { kind: 'theme'; value: ThemeName } | { kind: 'palette'; value: string };

export interface AppearanceActionContext {
  enabled: boolean;
  selectedTheme: ThemeName;
  selectedPalette: string;
  styleLocked: boolean;
  paletteLocked: boolean;
  /** 已有一次写入在路上（等重载），不再接受新的点选。 */
  busy: boolean;
}

export interface AppearanceActionDeps {
  setTheme(theme: ThemeName): Promise<void>;
  setPalette(id: string): Promise<void>;
  /**
   * 拖透明度：当场生效 + 写配置防抖（theme/appearance 的 setTransparency）；返回这次防抖写入的 Promise，同一窗口内的多次调用是同一个。
   * 可选：手写 deps 的老调用方不给也行（透明度区不可调）；createAppearanceDeps 总会给。
   */
  setTransparency?(value: number): Promise<void>;
  /** 「应用外观设置」被关掉时选液态玻璃：先把它打开（否则选了也不生效）。 */
  enable(): Promise<unknown>;
  onPending(choice: PendingChoice | null): void;
  onError(error: unknown): void;
}

/** 选界面风格：只读 / 忙 / 与当前相同时不动；停用状态下选液态玻璃先启用再切。 */
export async function chooseTheme(context: AppearanceActionContext, deps: AppearanceActionDeps, theme: ThemeName): Promise<void> {
  if (context.busy || context.styleLocked) return;
  if (context.enabled ? theme === context.selectedTheme : theme === 'standard') return;
  deps.onPending({ kind: 'theme', value: theme });
  try {
    if (!context.enabled) await deps.enable();
    await deps.setTheme(theme);
  } catch (error) {
    deps.onPending(null);
    deps.onError(error);
  }
}

/** 拖透明度要看的状态（视图数据里就有）。 */
export interface TransparencyActionContext {
  availability: TransparencyAvailability;
  locked: boolean;
  /** 已有一次风格 / 配色写入在路上（等重载），不再接受改动。 */
  busy: boolean;
}

/** 已经挂过报错回调的写入（同一次防抖写入只报一次错：拖动一路调用拿到的是同一个 Promise）。 */
const reportedTransparencyWrites = new WeakSet<Promise<void>>();

/** 拖透明度 / 恢复默认：不可调 / 只读 / 忙时不动；写入失败交给 onError（同一次写入只报一次）。不重载页面。 */
export function chooseTransparency(context: TransparencyActionContext, deps: Pick<AppearanceActionDeps, 'setTransparency' | 'onError'>, value: number): void {
  if (context.availability !== 'on' || context.locked || context.busy || deps.setTransparency === undefined) return;
  const write = deps.setTransparency(value);
  if (reportedTransparencyWrites.has(write)) return;
  reportedTransparencyWrites.add(write);
  write.catch((error: unknown) => deps.onError(error));
}

/** 选配色：只读 / 忙 / 与当前相同时不动。 */
export async function choosePalette(context: AppearanceActionContext, deps: AppearanceActionDeps, id: string): Promise<void> {
  if (context.busy || context.paletteLocked || id === context.selectedPalette) return;
  deps.onPending({ kind: 'palette', value: id });
  try {
    await deps.setPalette(id);
  } catch (error) {
    deps.onPending(null);
    deps.onError(error);
  }
}

// ─── 迷你预览（各自描绘该风格的样子；颜色读当前配色） ─────────────────────────────

/** '#RRGGBB' / 'rgb(a)(r, g, b…)' → 'r, g, b'（解析不了回 null）。 */
export function rgbTriple(color: string): string | null {
  const text = color.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(text);
  if (hex !== null) {
    const n = parseInt(hex[1]!, 16);
    return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})/i.exec(text);
  return rgb !== null ? `${rgb[1]}, ${rgb[2]}, ${rgb[3]}` : null;
}

/** 主文字色的 rgba（优先读配色运行时的 CSS 变量，缺省按 JS token 换算）。 */
const inkAlpha = (alpha: number): string => `rgba(var(--cpm-pal-text-primary-rgb, ${rgbTriple(TEXT_PRIMARY_RAW) ?? '41, 38, 27'}), ${alpha})`;

const line = (width: string, color: string, height = 4): CSSProperties => ({ display: 'block', width, height, borderRadius: 2, background: color });

export interface PreviewPalette {
  /** 当前配色是暗色方案（玻璃面板换暗玻璃配方）。 */
  dark: boolean;
  /** 当前配色的强调渐变（多彩方案；没有为 null）。 */
  accentGradient: string | null;
}

function StandardPreview() {
  return (
    <div aria-hidden className="cpm-appearance-preview" data-preview="standard" style={{ height: 92, borderRadius: 8, background: BG_LAYOUT_RAW, border: `1px solid ${BORDER_SUBTLE_RAW}`, display: 'flex', overflow: 'hidden' }}>
      <div style={{ width: '30%', background: SURFACE_SUBTLE_RAW, borderRight: `1px solid ${BORDER_SUBTLE_RAW}`, padding: '9px 8px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <i style={line('70%', ACCENT, 7)} />
        <i style={line('86%', inkAlpha(0.14))} />
        <i style={line('64%', inkAlpha(0.14))} />
        <i style={line('76%', inkAlpha(0.14))} />
      </div>
      <div style={{ flex: 1, padding: 9, display: 'flex', flexDirection: 'column', gap: 7 }}>
        <i style={line('46%', inkAlpha(0.2), 6)} />
        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          <i style={{ borderRadius: 6, background: BG_CONTAINER_RAW, border: `1px solid ${BORDER_SUBTLE_RAW}` }} />
          <i style={{ borderRadius: 6, background: BG_CONTAINER_RAW, border: `1px solid ${BORDER_SUBTLE_RAW}` }} />
        </div>
      </div>
    </div>
  );
}

/**
 * 玻璃预览的环境光：四团光读配色运行时的 --cpm-pal-ambient-{1..4}-rgb（第一团缺省跟强调色），
 * 底色读 --cpm-pal-glass-base；变量缺席时取陶土原值（= 改版前的预览）。
 */
const GLASS_PREVIEW_BG =
  'radial-gradient(62% 86% at 6% 4%, rgba(var(--cpm-pal-ambient-1-rgb, var(--cpm-pal-accent-rgb, 217, 119, 87)), .62), rgba(var(--cpm-pal-ambient-1-rgb, var(--cpm-pal-accent-rgb, 217, 119, 87)), 0) 74%),' +
  'radial-gradient(58% 76% at 98% 0%, rgba(var(--cpm-pal-ambient-2-rgb, 233, 196, 142), .7), rgba(var(--cpm-pal-ambient-2-rgb, 233, 196, 142), 0) 74%),' +
  'radial-gradient(58% 76% at 100% 100%, rgba(var(--cpm-pal-ambient-3-rgb, 126, 160, 142), .55), rgba(var(--cpm-pal-ambient-3-rgb, 126, 160, 142), 0) 74%),' +
  'radial-gradient(62% 76% at 32% 112%, rgba(var(--cpm-pal-ambient-4-rgb, 144, 181, 207), .58), rgba(var(--cpm-pal-ambient-4-rgb, 144, 181, 207), 0) 74%),' +
  'var(--cpm-pal-glass-base, #EFEBE2)';

function glassPane(dark: boolean): CSSProperties {
  return dark
    ? { background: 'rgba(255,255,255,.07)', border: '1px solid rgba(255,255,255,.14)', boxShadow: 'inset 0 1px 0 rgba(255,255,255,.12), 0 3px 10px rgba(0,0,0,.4)' }
    : {
        background: 'rgba(var(--cpm-pal-bg-container-rgb, 250, 249, 245), .58)',
        border: '1px solid rgba(255,255,255,.8)',
        boxShadow: 'inset 0 1px 0 rgba(255,255,255,.9), 0 3px 10px rgba(var(--cpm-pal-shadow-rgb, 41, 38, 27), .1)',
      };
}

function GlassPreview({ palette }: { palette: PreviewPalette }) {
  const pane = glassPane(palette.dark);
  const bubbleFill = palette.accentGradient ?? 'radial-gradient(circle at 50% 44%, rgb(var(--cpm-pal-accent-light-rgb, 228, 136, 104)), rgb(var(--cpm-pal-accent-dark-rgb, 192, 92, 60)))';
  return (
    <div
      aria-hidden
      className="cpm-appearance-preview"
      data-preview="glass"
      style={{ height: 92, borderRadius: 8, background: GLASS_PREVIEW_BG, border: `1px solid ${palette.dark ? 'rgba(255,255,255,.12)' : 'rgba(255,255,255,.7)'}`, position: 'relative', overflow: 'hidden' }}
    >
      <div className="cpm-appearance-preview-pane" style={{ ...pane, position: 'absolute', left: 5, top: 5, bottom: 5, width: '28%', borderRadius: 7, padding: '8px 7px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <i style={line('70%', `var(--cpm-pal-accent-gradient, ${ACCENT})`, 7)} />
        <i style={line('84%', inkAlpha(0.14))} />
        <i style={line('62%', inkAlpha(0.14))} />
        <i style={line('74%', inkAlpha(0.14))} />
      </div>
      <div style={{ position: 'absolute', left: '36%', right: 9, top: 9, bottom: 9, display: 'flex', flexDirection: 'column', gap: 7 }}>
        <i style={line('46%', inkAlpha(0.2), 6)} />
        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          <i className="cpm-appearance-preview-pane" style={{ ...pane, borderRadius: 6 }} />
          <i className="cpm-appearance-preview-pane" style={{ ...pane, borderRadius: 6 }} />
        </div>
      </div>
      <i
        style={{
          position: 'absolute',
          right: 16,
          bottom: 14,
          width: 18,
          height: 18,
          borderRadius: '50%',
          background: `radial-gradient(ellipse 60% 36% at 50% 16%, rgba(255,255,255,.7), rgba(255,255,255,0) 74%), ${bubbleFill}`,
          boxShadow: '0 0 0 4px rgba(255,255,255,.28), 0 4px 10px rgba(var(--cpm-pal-accent-hover-rgb, 193, 95, 60), .4)',
        }}
      />
    </div>
  );
}

// ─── 纯展示组件（无 hooks） ───────────────────────────────────────────────

function activateOnKey(event: KeyboardEvent, action: () => void): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    action();
  }
}

function Badge({ kind, children }: { kind: PaletteBadgeKey; children: ReactNode }) {
  return (
    <span
      className="cpm-appearance-badge"
      data-badge={kind}
      style={{ flex: 'none', fontSize: 10, lineHeight: '16px', color: kind === 'default' ? ACCENT : TEXT_SECONDARY, background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 999, padding: '0 6px', whiteSpace: 'nowrap' }}
    >
      {children}
    </span>
  );
}

export interface ThemeOptionProps {
  value: ThemeName;
  on: boolean;
  disabled: boolean;
  pending: boolean;
  title: string;
  badge?: string;
  hint: string;
  selectedLabel: string;
  preview: ReactNode;
  onSelect(value: ThemeName): void;
}

export function ThemeOption({ value, on, disabled, pending, title, badge, hint, selectedLabel, preview, onSelect }: ThemeOptionProps) {
  const select = (): void => {
    if (!disabled) onSelect(value);
  };
  return (
    <div
      role="radio"
      aria-checked={on}
      aria-disabled={disabled}
      aria-busy={pending || undefined}
      tabIndex={disabled ? -1 : 0}
      data-value={value}
      className="cpm-appearance-option"
      onClick={select}
      onKeyDown={(event) => activateOnKey(event, select)}
      style={{
        border: `1px solid ${on ? ACCENT : BORDER_SUBTLE}`,
        boxShadow: on ? `0 0 0 1px ${ACCENT}` : undefined,
        borderRadius: 12,
        background: on ? ACCENT_SOFT_BG : BG_LAYOUT,
        padding: 10,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !on ? 0.6 : 1,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        minWidth: 0,
      }}
    >
      {preview}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '0 2px', minWidth: 0 }}>
        <b style={{ fontSize: 13, color: TEXT_PRIMARY, minWidth: 0, overflowWrap: 'anywhere' }}>{title}</b>
        {badge !== undefined && <Badge kind="default">{badge}</Badge>}
        <span style={{ flex: 1 }} />
        {pending ? <LoadingOutlined style={{ color: ACCENT, fontSize: 13 }} /> : on && <CheckCircleFilled style={{ color: ACCENT, fontSize: 14 }} aria-label={selectedLabel} />}
      </div>
      <span style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.5, padding: '0 2px' }}>{hint}</span>
    </div>
  );
}

export interface PaletteCardProps {
  card: PaletteCardInfo;
  text: AppearanceText;
  on: boolean;
  disabled: boolean;
  pending: boolean;
  onSelect(id: string): void;
}

export function PaletteCard({ card, text, on, disabled, pending, onSelect }: PaletteCardProps) {
  const badges = paletteBadges(card, text);
  const select = (): void => {
    if (!disabled) onSelect(card.id);
  };
  return (
    <div
      role="radio"
      aria-checked={on}
      aria-disabled={disabled}
      aria-busy={pending || undefined}
      aria-label={text.paletteAria(card.name, badges.map((badge) => badge.label))}
      tabIndex={disabled ? -1 : 0}
      data-palette={card.id}
      data-dark={card.dark ? '' : undefined}
      data-gradient={card.gradient ? '' : undefined}
      className="cpm-palette-card"
      onClick={select}
      onKeyDown={(event) => activateOnKey(event, select)}
      style={{
        border: `1px solid ${on ? ACCENT : BORDER_SUBTLE}`,
        boxShadow: on ? `0 0 0 1px ${ACCENT}` : undefined,
        borderRadius: 12,
        background: on ? ACCENT_SOFT_BG : BG_LAYOUT,
        padding: 10,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !on ? 0.6 : 1,
        display: 'flex',
        flexDirection: 'column',
        gap: 7,
        minWidth: 0,
      }}
    >
      <div aria-hidden className="cpm-palette-swatches" style={{ display: 'flex', height: 26, borderRadius: 7, overflow: 'hidden', border: `1px solid ${BORDER_SUBTLE}` }}>
        {card.swatches.map((color, index) => (
          // 色块是方案数据本身（不是界面配色）：第一块是强调色、画宽一点，多彩方案的第一块画它的渐变
          <i key={`${index}-${color}`} className="cpm-palette-swatch" style={{ flex: index === 0 ? 1.6 : 1, background: index === 0 && card.accentGradient !== null ? card.accentGradient : color }} />
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, padding: '0 2px' }}>
        {/* 名称 + 角标在左侧自行换行，对勾固定在右上 */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          <b style={{ fontSize: 13, color: TEXT_PRIMARY, minWidth: 0, overflowWrap: 'anywhere' }}>{card.name}</b>
          {badges.map((badge) => (
            <Badge key={badge.key} kind={badge.key}>
              {badge.label}
            </Badge>
          ))}
        </div>
        {pending ? (
          <LoadingOutlined style={{ color: ACCENT, fontSize: 13, flex: 'none', marginTop: 2 }} />
        ) : (
          on && <CheckCircleFilled style={{ color: ACCENT, fontSize: 14, flex: 'none', marginTop: 2 }} aria-label={text.selected} />
        )}
      </div>
      <span style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.5, padding: '0 2px', overflowWrap: 'anywhere' }}>{card.description}</span>
    </div>
  );
}

function LockHint({ hint }: { hint: string }) {
  return (
    <div className="cpm-appearance-lock" style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.6 }}>
      <LockOutlined style={{ marginTop: 3 }} />
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{hint}</span>
    </div>
  );
}

function SectionHeader({ title, status, intro }: { title: string; status?: ReactNode; intro: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: TEXT_PRIMARY }}>{title}</span>
        {status !== undefined && <span style={{ fontSize: 11, color: TEXT_SECONDARY }}>{status}</span>}
      </div>
      <span style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.6 }}>{intro}</span>
    </div>
  );
}

export interface AppearancePanelViewProps {
  text: AppearanceText;
  /** 风格区选中项（「应用外观设置」关闭时恒为 standard）。 */
  selectedTheme: ThemeName;
  /** 「当前效果」一句话（describeAppearance）。 */
  effect: string;
  /** 本机能上的原生材质（describeCapability；浏览器里没有）。 */
  capability?: string;
  /** 液态玻璃档下按钮的画法（describeButtons；标准档没有）。 */
  buttons?: string;
  palettes: readonly PaletteCardInfo[];
  selectedPalette: string;
  /** 预览用的当前配色信息。 */
  previewPalette: PreviewPalette;
  /** 「应用外观设置」开关。 */
  enabled: boolean;
  /** 偏好是液态玻璃但系统开了「减少透明度」。 */
  reducedWhileGlass: boolean;
  /** 风格区只读原因（配置文件提供了 theme，或关掉了 enabled）。 */
  styleLock?: string;
  /** 配色区只读原因（配置文件提供了 palette）。 */
  paletteLock?: string;
  /** 透明度区（buildAppearanceViewModel 给；没给 = 不显示这一区）。 */
  transparency?: TransparencyViewModel;
  pending: PendingChoice | null;
  onSelectTheme(theme: ThemeName): void;
  onSelectPalette(id: string): void;
  /**
   * 拖透明度 / 恢复默认（可选）。不给时视图自己走 chooseTransparency + createAppearanceDeps（即 theme/appearance 的 setTransparency），
   * 写入失败弹 toast——引导页等直接复用视图的地方不用另接。
   */
  onChangeTransparency?(value: number): void;
}

/** 视图没接 onChangeTransparency 时的缺省写入：setTransparency，失败弹 toast（同一次写入只弹一次）。 */
function defaultTransparencyChange(view: TransparencyViewModel, busy: boolean, text: AppearanceText, value: number): void {
  chooseTransparency(
    { availability: view.availability, locked: view.lock !== undefined, busy },
    createAppearanceDeps({ onPending: () => undefined, onError: (error) => void message.error(describeSaveError(error, text)) }),
    value,
  );
}

export interface TransparencySectionProps {
  view: TransparencyViewModel;
  text: AppearanceText;
  /** 风格 / 配色写入在路上（页面即将重载）。 */
  busy: boolean;
  onChange(value: number): void;
}

/** 透明度区：更实 ←滑杆→ 更通透 + 当前值 +「恢复默认」；标准档 / 减少透明度 / 只读 / 忙时灰掉。 */
export function TransparencySection({ view, text, busy, onChange }: TransparencySectionProps) {
  const locked = view.lock !== undefined;
  const disabled = view.availability !== 'on' || locked || busy;
  const isDefault = view.value === view.defaultValue;
  const status = locked ? text.readonly : busy ? text.reloading : undefined;
  return (
    <section className="cpm-appearance-section" data-section="transparency" data-availability={view.availability} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <SectionHeader title={text.transparencyTitle} status={status} intro={view.hint} />
      <div className="cpm-appearance-transparency" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', opacity: disabled ? 0.6 : 1 }}>
        <span style={{ fontSize: 12, color: TEXT_SECONDARY, whiteSpace: 'nowrap' }}>{text.transparencyLess}</span>
        <Slider
          className="cpm-appearance-transparency-slider"
          style={{ flex: '1 1 180px', minWidth: 140, margin: '6px 4px' }}
          min={TRANSPARENCY_MIN}
          max={TRANSPARENCY_MAX}
          step={1}
          value={view.value}
          disabled={disabled}
          ariaLabelForHandle={text.transparencyAria}
          tooltip={{ formatter: (value) => text.transparencyValue(value ?? view.value, value === view.defaultValue) }}
          onChange={(value) => onChange(value)}
        />
        <span style={{ fontSize: 12, color: TEXT_SECONDARY, whiteSpace: 'nowrap' }}>{text.transparencyMore}</span>
        <b className="cpm-appearance-transparency-value" style={{ fontSize: 12, fontWeight: 600, color: TEXT_PRIMARY, minWidth: 28, textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
          {text.transparencyValue(view.value, isDefault)}
        </b>
        {/* 已是默认值时不显示（visibility 占着位，拖动时滑杆长度不跳；不是 disabled——默认态里没有一颗点不了的按钮） */}
        <Button
          size="small"
          className="cpm-appearance-transparency-reset"
          disabled={disabled}
          aria-hidden={isDefault || undefined}
          tabIndex={isDefault ? -1 : undefined}
          style={isDefault ? { visibility: 'hidden' } : undefined}
          onClick={() => onChange(view.defaultValue)}
        >
          {text.transparencyReset}
        </Button>
      </div>
      {view.availability === 'standard' && <span className="cpm-appearance-transparency-note" style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.6 }}>{text.transparencyStandard}</span>}
      {view.availability === 'reduced' && <span className="cpm-appearance-transparency-note" style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.6 }}>{text.transparencyReduced}</span>}
      {locked && <LockHint hint={view.lock!} />}
    </section>
  );
}

/** 外观面板本体（纯 props，无 hooks）。 */
export function AppearancePanelView(props: AppearancePanelViewProps) {
  const { text, selectedTheme, effect, capability, buttons, palettes, selectedPalette, previewPalette, enabled, reducedWhileGlass, styleLock, paletteLock, pending, transparency } = props;
  const busy = pending !== null;
  const styleDisabled = styleLock !== undefined || busy;
  const paletteDisabled = paletteLock !== undefined || busy;
  const statusOf = (locked: boolean): string | undefined => (locked ? text.readonly : busy ? text.reloading : undefined);
  return (
    <div className="cpm-card cpm-appearance" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="cpm-appearance-section" data-section="style" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <SectionHeader title={text.styleTitle} status={statusOf(styleLock !== undefined)} intro={text.styleIntro} />
        <div role="radiogroup" aria-label={text.styleGroupLabel} style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          <ThemeOption
            value="glass"
            on={enabled && selectedTheme === 'glass'}
            disabled={styleDisabled}
            pending={pending?.kind === 'theme' && pending.value === 'glass'}
            title={text.glassTitle}
            badge={text.defaultBadge}
            hint={text.glassHint}
            selectedLabel={text.selected}
            preview={<GlassPreview palette={previewPalette} />}
            onSelect={props.onSelectTheme}
          />
          <ThemeOption
            value="standard"
            on={!enabled || selectedTheme === 'standard'}
            disabled={styleDisabled}
            pending={pending?.kind === 'theme' && pending.value === 'standard'}
            title={text.standardTitle}
            hint={text.standardHint}
            selectedLabel={text.selected}
            preview={<StandardPreview />}
            onSelect={props.onSelectTheme}
          />
        </div>
        <div className="cpm-appearance-effect" style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 12, color: TEXT_SECONDARY, flexWrap: 'wrap' }}>
          <span>{text.effectLabel}</span>
          <b style={{ color: TEXT_PRIMARY, fontWeight: 600 }}>{effect}</b>
          {capability !== undefined && <span>· {capability}</span>}
          {buttons !== undefined && <span className="cpm-appearance-buttons">· {buttons}</span>}
        </div>
        {reducedWhileGlass && <Alert type="info" showIcon message={text.reducedTransparency} />}
        {!enabled && (
          <Alert
            type="warning"
            showIcon
            message={text.disabled}
            action={
              styleDisabled ? undefined : (
                <Button size="small" onClick={() => props.onSelectTheme('glass')}>
                  {text.reenable}
                </Button>
              )
            }
          />
        )}
        {styleLock !== undefined && <LockHint hint={styleLock} />}
      </section>
      {transparency !== undefined && (
        <TransparencySection
          view={transparency}
          text={text}
          busy={busy}
          onChange={(value) => (props.onChangeTransparency !== undefined ? props.onChangeTransparency(value) : defaultTransparencyChange(transparency, busy, text, value))}
        />
      )}
      <section className="cpm-appearance-section" data-section="palette" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <SectionHeader title={text.paletteTitle} status={statusOf(paletteLock !== undefined)} intro={text.paletteIntro} />
        <div role="radiogroup" aria-label={text.paletteGroupLabel} className="cpm-palette-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(168px, 1fr))', gap: 10 }}>
          {palettes.map((card) => (
            <PaletteCard
              key={card.id}
              card={card}
              text={text}
              on={card.id === selectedPalette}
              disabled={paletteDisabled}
              pending={pending?.kind === 'palette' && pending.value === card.id}
              onSelect={props.onSelectPalette}
            />
          ))}
        </div>
        {paletteLock !== undefined && <LockHint hint={paletteLock} />}
      </section>
      <ul className="cpm-appearance-notes" style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.75 }}>
        <li>{text.noteMaterial}</li>
        <li>{text.noteReduced}</li>
      </ul>
    </div>
  );
}

// ─── 容器：接 hooks、写入与错误提示 ─────────────────────────────────────────

/** 视图数据的输入（容器从 hooks 取；单测直接造）。 */
export interface AppearanceViewInputs {
  text: AppearanceText;
  /** useAppearance() 的解析结果。 */
  resolved: AppearanceEffectInput & { palette: string; dark?: boolean };
  /** GET /config/appearance（未加载为 undefined）。 */
  descriptor: ConfigNamespaceDescriptor | undefined;
  /** /app/info 的壳材质（浏览器 / 旧壳为 undefined）。 */
  shellMaterial: ShellMaterial | undefined;
  palettes: readonly PaletteLike[];
  defaultPaletteId: string;
}

export type AppearanceViewModel = Omit<AppearancePanelViewProps, 'pending' | 'onSelectTheme' | 'onSelectPalette' | 'onChangeTransparency'>;

/**
 * hooks 的原始输入 → 面板视图数据：选中项优先按配置（加载前按解析结果），配置文件提供的键对应区只读；
 * 「应用外观设置」关掉且 enabled 本身由配置文件提供时，风格区也只读（打不开它）。
 */
export function buildAppearanceViewModel(inputs: AppearanceViewInputs): AppearanceViewModel {
  const { text, resolved, descriptor } = inputs;
  const config = readAppearanceConfig(descriptor);
  const enabled = config?.enabled !== false;
  const themeLock = fileLockHint(descriptor, ['theme']);
  const enabledLock = enabled ? undefined : fileLockHint(descriptor, ['enabled']);
  const selectedTheme: ThemeName = enabled ? (config?.theme ?? resolved.preference) : 'standard';
  const current = inputs.palettes.find((palette) => palette.id === resolved.palette);
  const transparency = describeTransparency({ resolved, selectedTheme, enabled, configValue: config?.transparency, lock: fileLockHint(descriptor, ['transparency']), text });
  return {
    text,
    selectedTheme,
    effect: describeAppearance(resolved, text),
    capability: describeCapability(inputs.shellMaterial, text),
    buttons: describeButtons(resolved, text),
    palettes: buildPaletteCards(inputs.palettes, text, inputs.defaultPaletteId),
    selectedPalette: config?.palette ?? resolved.palette,
    previewPalette: { dark: current?.dark === true || resolved.dark === true, accentGradient: current?.accentGradient ?? null },
    enabled,
    reducedWhileGlass: resolved.reducedTransparency && selectedTheme === 'glass',
    styleLock: themeLock ?? enabledLock,
    paletteLock: fileLockHint(descriptor, ['palette']),
    transparency,
  };
}

/**
 * 点选动作的写入实现：setTheme / setPalette（写配置 → 更新首帧缓存 → 整页重载）+ setTransparency（当场生效、写配置防抖、不重载）
 * + 重新打开「应用外观设置」。
 */
export function createAppearanceDeps(handlers: Pick<AppearanceActionDeps, 'onPending' | 'onError'>): AppearanceActionDeps {
  return {
    setTheme,
    setPalette,
    setTransparency,
    enable: () => updateConfigNamespace(APPEARANCE_NAMESPACE, { enabled: true }),
    ...handlers,
  };
}

export interface AppearancePanelProps {
  /** 写入失败（风格 / 配色 / 透明度）时调它；不给就弹 toast（describeSaveError）。引导页等想就地显示错误的地方传。 */
  onError?: (error: unknown) => void;
}

interface AppearanceController {
  view: AppearanceViewModel;
  pending: PendingChoice | null;
  selectTheme(theme: ThemeName): void;
  selectPalette(id: string): void;
  changeTransparency(value: number): void;
}

/** hooks + 写入 + 错误提示（卡片形态 AppearancePanel 与行形态 AppearanceRows 共用）。 */
function useAppearanceController(onError: ((error: unknown) => void) | undefined): AppearanceController {
  const m = useMessages();
  const text = m.settings.appearance;
  const resolved = useAppearance();
  const info = useAppInfo();
  const { data } = useConfig(APPEARANCE_NAMESPACE);
  const [pending, setPending] = useState<PendingChoice | null>(null);
  const resetTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  const view = buildAppearanceViewModel({
    text,
    resolved,
    descriptor: data,
    shellMaterial: info.data?.shell?.material,
    palettes: PALETTES,
    defaultPaletteId: DEFAULT_PALETTE_ID,
  });
  const context: AppearanceActionContext = {
    enabled: view.enabled,
    selectedTheme: view.selectedTheme,
    selectedPalette: view.selectedPalette,
    styleLocked: view.styleLock !== undefined,
    paletteLocked: view.paletteLock !== undefined,
    busy: pending !== null,
  };
  const deps = createAppearanceDeps({
    onPending: (choice) => {
      window.clearTimeout(resetTimer.current);
      setPending(choice);
      // 正常情况下写入成功即整页重载；万一没重载，过一会儿恢复可点
      if (choice !== null) resetTimer.current = window.setTimeout(() => setPending(null), PENDING_RESET_MS);
    },
    onError: (error) => {
      if (onError !== undefined) onError(error);
      else void message.error(describeSaveError(error, text));
    },
  });
  const transparencyContext: TransparencyActionContext | undefined =
    view.transparency === undefined ? undefined : { availability: view.transparency.availability, locked: view.transparency.lock !== undefined, busy: pending !== null };

  return {
    view,
    pending,
    selectTheme: (theme) => void chooseTheme(context, deps, theme),
    selectPalette: (id) => void choosePalette(context, deps, id),
    changeTransparency: (value) => {
      if (transparencyContext !== undefined) chooseTransparency(transparencyContext, deps, value);
    },
  };
}

/** 卡片形态（安装引导的外观步嵌的就是它）。 */
export function AppearancePanel({ onError }: AppearancePanelProps = {}) {
  const controller = useAppearanceController(onError);
  return <AppearancePanelView {...controller.view} pending={controller.pending} onSelectTheme={controller.selectTheme} onSelectPalette={controller.selectPalette} onChangeTransparency={controller.changeTransparency} />;
}

// ─── 行形态（设置弹窗「外观」组；一行显示、名称在前、长说明进右侧解释面板） ─────────────────

/** 行的 data-key（= appearance 面的字段键；深链 ?ns=appearance&field=… 据此定位）。 */
export const APPEARANCE_ROW_KEYS = ['theme', 'enabled', 'transparency', 'palette'] as const;

export interface RowHelp {
  text: string;
  meta?: Array<{ label: string; value: string }>;
}

/** 风格行的解释：说明 + 两条备注 + 减少透明度 / 只读提示；meta = 当前效果（含本机材质与按钮画法）。 */
export function styleRowHelp(view: Pick<AppearanceViewModel, 'effect' | 'capability' | 'buttons' | 'reducedWhileGlass' | 'styleLock'>, text: AppearanceText): RowHelp {
  const lines = [text.styleIntro, text.noteMaterial, text.noteReduced];
  if (view.reducedWhileGlass) lines.push(text.reducedTransparency);
  if (view.styleLock !== undefined) lines.push(view.styleLock);
  const effect = [view.effect, view.capability, view.buttons].filter((part): part is string => part !== undefined && part !== '').join(' · ');
  return { text: lines.join('\n'), meta: [{ label: text.effectLabel, value: effect }] };
}

/** 透明度行的解释：按材质的一句话 + 减少透明度 / 只读提示。 */
export function transparencyRowHelp(view: TransparencyViewModel, text: AppearanceText): string {
  const lines = [view.hint];
  if (view.availability === 'reduced') lines.push(text.transparencyReduced);
  if (view.lock !== undefined) lines.push(view.lock);
  return lines.join('\n');
}

/** 配色行的解释：说明 + 只读提示。 */
export function paletteRowHelp(view: Pick<AppearanceViewModel, 'paletteLock'>, text: AppearanceText): string {
  return [text.paletteIntro, ...(view.paletteLock !== undefined ? [view.paletteLock] : [])].join('\n');
}

/** 悬停某个配色色块时发布的条目：名称 + 一句话 + 角标。 */
export function paletteSwatchHelp(card: PaletteCardInfo, text: AppearanceText): SettingsHelpEntry {
  const badges = paletteBadges(card, text).map((badge) => badge.label);
  return { title: card.name, text: badges.length > 0 ? `${card.description}\n${badges.join(' · ')}` : card.description };
}

/** 透明度行是否出现：只在液态玻璃档（含系统减少透明度时的灰掉态）。 */
export function transparencyRowVisible(view: TransparencyViewModel | undefined): view is TransparencyViewModel {
  return view !== undefined && view.availability !== 'standard';
}

export interface PaletteSwatchesProps {
  cards: readonly PaletteCardInfo[];
  selected: string;
  disabled: boolean;
  /** 正在写的方案 id。 */
  pending: string | null;
  text: AppearanceText;
  /** 移出色块时回到的行说明。 */
  rowHelp: SettingsHelpEntry;
  onSelect(id: string): void;
}

/** 一行色块：圆形色块（多彩方案画它的渐变）、选中描边 + 对勾、写入中转圈；悬停单个色块时解释面板显示该方案，移开回到行说明。 */
export function PaletteSwatches({ cards, selected, disabled, pending, text, rowHelp, onSelect }: PaletteSwatchesProps) {
  const publish = useSettingsHelp((state) => state.publish);
  return (
    <div role="radiogroup" aria-label={text.paletteGroupLabel} className="cpm-appearance-swatches" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '0 2px' }}>
      {cards.map((card) => {
        const on = card.id === selected;
        const busy = pending === card.id;
        const badges = paletteBadges(card, text).map((badge) => badge.label);
        return (
          <button
            type="button"
            key={card.id}
            role="radio"
            aria-checked={on}
            aria-disabled={disabled}
            aria-busy={busy || undefined}
            aria-label={text.paletteAria(card.name, badges)}
            title={card.name}
            data-palette={card.id}
            data-dark={card.dark ? '' : undefined}
            data-gradient={card.gradient ? '' : undefined}
            className={`cpm-appearance-swatch${on ? ' is-on' : ''}`}
            disabled={disabled}
            onClick={() => {
              if (!disabled) onSelect(card.id);
            }}
            onMouseEnter={() => publish(paletteSwatchHelp(card, text))}
            onMouseLeave={() => publish(rowHelp)}
            onFocus={() => publish(paletteSwatchHelp(card, text))}
            style={{
              width: 22,
              height: 22,
              borderRadius: '50%',
              border: 'none',
              padding: 0,
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled && !on ? 0.55 : 1,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#fff',
              fontSize: 11,
              // 色块是方案数据本身（不是界面配色）：多彩方案画它的渐变，纯色方案画强调色
              background: card.accentGradient ?? card.swatches[0] ?? ACCENT,
              boxShadow: on ? `0 0 0 2px ${BG_CONTAINER}, 0 0 0 4px ${ACCENT}` : `inset 0 0 0 1px ${BORDER_SUBTLE}`,
            }}
          >
            {busy ? <LoadingOutlined /> : on ? <CheckOutlined aria-label={text.selected} /> : null}
          </button>
        );
      })}
    </div>
  );
}

/** 透明度行的控件：200px 滑杆 + 当前值 +「恢复默认」（默认值时隐藏占位，滑杆长度不跳）。 */
export function TransparencyControl({ view, text, busy, onChange }: TransparencySectionProps) {
  const locked = view.lock !== undefined;
  const disabled = view.availability !== 'on' || locked || busy;
  const isDefault = view.value === view.defaultValue;
  return (
    <span className="cpm-appearance-transparency" data-availability={view.availability} style={{ display: 'inline-flex', alignItems: 'center', gap: 10, opacity: disabled ? 0.6 : 1 }}>
      <Slider
        className="cpm-appearance-transparency-slider"
        style={{ width: 200, margin: '4px 2px' }}
        min={TRANSPARENCY_MIN}
        max={TRANSPARENCY_MAX}
        step={1}
        value={view.value}
        disabled={disabled}
        ariaLabelForHandle={text.transparencyAria}
        tooltip={{ formatter: (value) => text.transparencyValue(value ?? view.value, value === view.defaultValue) }}
        onChange={(value) => onChange(value)}
      />
      <b className="cpm-appearance-transparency-value" style={{ fontSize: 12, fontWeight: 600, color: TEXT_PRIMARY, minWidth: 28, textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
        {text.transparencyValue(view.value, isDefault)}
      </b>
      <Button
        size="small"
        className="cpm-appearance-transparency-reset"
        disabled={disabled}
        aria-hidden={isDefault || undefined}
        tabIndex={isDefault ? -1 : undefined}
        style={isDefault ? { visibility: 'hidden' } : undefined}
        onClick={() => onChange(view.defaultValue)}
      >
        {text.transparencyReset}
      </Button>
    </span>
  );
}

export interface AppearanceRowsViewProps extends AppearancePanelViewProps {
  /** 深链命中要高亮的行（data-key）。 */
  flashKey?: string | null;
}

/** 行形态本体：风格 / （关着时）应用外观设置 / 透明度（玻璃档）/ 配色，各一行。 */
export function AppearanceRowsView(props: AppearanceRowsViewProps) {
  const { text, selectedTheme, enabled, reducedWhileGlass, styleLock, paletteLock, pending, transparency, palettes, selectedPalette, flashKey } = props;
  const busy = pending !== null;
  const styleDisabled = styleLock !== undefined || busy;
  const paletteDisabled = paletteLock !== undefined || busy;
  const themeValue: ThemeName = enabled ? selectedTheme : 'standard';
  const style = styleRowHelp(props, text);
  const paletteHelp = paletteRowHelp(props, text);
  const rowClass = (key: string): string => `cpm-cfg-row${flashKey === key ? ' cpm-cfg-row-focus' : ''}`;
  const lock = (hint: string): ReactNode => (
    <Tooltip title={hint}>
      <LockOutlined className="cpm-cfg-lock" aria-label={hint} />
    </Tooltip>
  );
  const onTransparency = (value: number): void => {
    if (props.onChangeTransparency !== undefined) props.onChangeTransparency(value);
    else if (transparency !== undefined) defaultTransparencyChange(transparency, busy, text, value);
  };
  return (
    <div className="cpm-cfg-rows cpm-appearance-rows" data-theme={themeValue}>
      <SettingRow
        className={rowClass('theme')}
        data-key="theme"
        label={text.styleTitle}
        helpTitle={text.styleTitle}
        help={style.text}
        helpMeta={style.meta}
        meta={
          <>
            {pending?.kind === 'theme' && <LoadingOutlined aria-label={text.reloading} title={text.reloading} />}
            {reducedWhileGlass && (
              <Tooltip title={text.reducedTransparency}>
                <ExclamationCircleOutlined className="cpm-cfg-warn" aria-label={text.reducedTransparency} />
              </Tooltip>
            )}
            {styleLock !== undefined && lock(styleLock)}
          </>
        }
        control={
          <Segmented
            size="small"
            className="cpm-appearance-theme"
            value={themeValue}
            disabled={styleDisabled}
            options={[
              { label: text.glassTitle, value: 'glass' },
              { label: text.standardTitle, value: 'standard' },
            ]}
            onChange={(value) => props.onSelectTheme(value as ThemeName)}
          />
        }
      />
      {!enabled && (
        <SettingRow
          className={rowClass('enabled')}
          data-key="enabled"
          label={text.enabledTitle}
          helpTitle={text.enabledTitle}
          help={[text.disabled, ...(styleLock !== undefined ? [styleLock] : [])].join('\n')}
          meta={
            <>
              <span className="cpm-cfg-warn">{text.enabledOff}</span>
              {styleLock !== undefined && lock(styleLock)}
            </>
          }
          control={
            styleDisabled ? null : (
              <Button size="small" className="cpm-appearance-reenable" onClick={() => props.onSelectTheme('glass')}>
                {text.reenable}
              </Button>
            )
          }
        />
      )}
      {transparencyRowVisible(transparency) && (
        <SettingRow
          className={rowClass('transparency')}
          data-key="transparency"
          label={text.transparencyTitle}
          helpTitle={text.transparencyTitle}
          help={transparencyRowHelp(transparency, text)}
          meta={transparency.lock !== undefined ? lock(transparency.lock) : undefined}
          control={<TransparencyControl view={transparency} text={text} busy={busy} onChange={onTransparency} />}
        />
      )}
      <SettingRow
        className={rowClass('palette')}
        data-key="palette"
        label={text.paletteTitle}
        helpTitle={text.paletteTitle}
        help={paletteHelp}
        meta={
          <>
            {pending?.kind === 'palette' && <LoadingOutlined aria-label={text.reloading} title={text.reloading} />}
            {paletteLock !== undefined && lock(paletteLock)}
          </>
        }
        control={
          <PaletteSwatches
            cards={palettes}
            selected={selectedPalette}
            disabled={paletteDisabled}
            pending={pending?.kind === 'palette' ? pending.value : null}
            text={text}
            rowHelp={{ title: text.paletteTitle, text: paletteHelp }}
            onSelect={props.onSelectPalette}
          />
        }
      />
    </div>
  );
}

export interface AppearanceRowsProps extends AppearancePanelProps {
  /** 深链 ?ns=appearance&field=<theme | enabled | transparency | palette>：高亮对应行。 */
  focusField?: string;
}

/** 行形态容器（设置弹窗「外观」组）。 */
export function AppearanceRows({ onError, focusField }: AppearanceRowsProps = {}) {
  const controller = useAppearanceController(onError);
  const rootRef = useRef<HTMLDivElement>(null);
  const flashKey = useFocusFlash(rootRef, focusField, true);
  return (
    <div ref={rootRef}>
      <AppearanceRowsView {...controller.view} pending={controller.pending} flashKey={flashKey} onSelectTheme={controller.selectTheme} onSelectPalette={controller.selectPalette} onChangeTransparency={controller.changeTransparency} />
    </div>
  );
}
