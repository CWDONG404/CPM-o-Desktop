/**
 * 配色方案（2026-09-30 定稿：9 套，默认海盐蓝 ocean）——由 docs/liquid-glass-demo/variants/palettes.json 转来，tokens 键名不变。
 *
 * - 方案 id 与 @cpmo/core 的 APPEARANCE_PALETTE_IDS / DARK_PALETTE_IDS 逐项一致（admin-web 不依赖 @cpmo/core，这里留一份，
 *   test/palettes.test.ts 读 core 源码守一致）。名称 / 说明走文案包（settings.appearance.palettes.<id>），这里的中文只作兜底。
 * - 首帧：index.html 的内联脚本在 app 模块载入前按 localStorage 缓存（PALETTE_CACHE_KEY，= serializePalette 的结果）
 *   摆好 window.__CPM_PALETTE__（方案对象）、<html data-cpm-palette=<id> [data-cpm-dark]> 与 :root 上的全部 --cpm-pal-* 变量
 *   （暗色方案另加 color-scheme: dark）；没有缓存时用内联的缺省方案（ocean）快照，快照与 derivePalette 的一致性有单测守。
 * - 模块载入：tokens.ts / antdTheme.ts 经 activePalette() 取值——按 __CPM_PALETTE__.id 在本表里重新派生（缓存只管首帧，
 *   不信缓存里的色值）；取不到（单测环境 / 首帧脚本没跑）时返回 null，调用方逐字用改造前的原值（= 陶土 terracotta）。
 *   CSS 里的 var(--cpm-pal-*, 原值) 兜底也是陶土原值，两边始终一致；浏览器里首帧脚本保证一定有方案对象。
 * - derivePalette：方案 → 派生色 + CSS 变量表，算法照搬演示台 boot.js（强调色的深浅变体按「新强调色 − 陶土」的色相 / 饱和度 /
 *   明度差换算；挂钩按需写），另加标准档要用的几个中性挂钩（侧栏底、强描边、第三级文字……）。规则统一：派生所依赖的 token
 *   与陶土逐项相同 → 逐字取改造前的原值，所以「陶土 + 标准档」与改造前逐像素一致。
 *
 * 纯数据 + 纯函数（无副作用、不碰 DOM），单测见 test/palettes.test.ts。
 */

/** 方案 id（顺序即设置页卡片顺序；与 @cpmo/core APPEARANCE_PALETTE_IDS 一致）。 */
export const PALETTE_IDS = ['ocean', 'terracotta', 'mint', 'violet', 'rose', 'graphite', 'aurora', 'cyber', 'nebula'] as const;
export type PaletteId = (typeof PALETTE_IDS)[number];
/** 暗色方案（antd darkAlgorithm + color-scheme: dark；与 @cpmo/core DARK_PALETTE_IDS 一致）。 */
export const DARK_PALETTE_IDS = ['cyber', 'nebula'] as const satisfies readonly PaletteId[];
/** 缺省方案：海盐蓝（配置缺省值、首帧无缓存时、未知 id 时）。 */
export const DEFAULT_PALETTE_ID: PaletteId = 'ocean';
/** 改造前的产品色 = 陶土：源码里所有 var(--cpm-pal-*, 原值) / JS 兜底的「原值」都是它。 */
export const ORIGINAL_PALETTE_ID: PaletteId = 'terracotta';

/** tokens 键（palettes.json 的键名，固定；tokens.ts / antdTheme.ts 的色常量按它取值）。 */
export const PALETTE_TOKEN_KEYS = [
  'accent',
  'accentHover',
  'accentActive',
  'accentSoftBg',
  'bgLayout',
  'bgContainer',
  'siderBg',
  'textPrimary',
  'textSecondary',
  'borderSubtle',
  'surfaceSubtle',
  'glassTextSecondary',
  'glassTextTertiary',
  'glassFill',
  'glassFillElevated',
  'glassBorder',
  'glassBorderSubtle',
] as const;
export type PaletteTokenKey = (typeof PALETTE_TOKEN_KEYS)[number];
/** 值必须是具体色值（#RRGGBB 或 rgba(...)）：antd 的派生色、canvas、SVG 表现属性都不认 var()。 */
export type PaletteTokens = Readonly<Record<PaletteTokenKey, string>>;

export interface PaletteDef {
  readonly id: PaletteId;
  /** 中文名（兜底；界面文案按 id 从文案包取）。 */
  readonly name: string;
  /** 分组（中文兜底）。 */
  readonly group?: string;
  /** 一句话说明（中文兜底）。 */
  readonly desc: string;
  readonly dark: boolean;
  /** 设置页色块（多彩方案第一块画渐变）。 */
  readonly swatches: readonly string[];
  readonly tokens: PaletteTokens;
  /** 主操作 / 选中态的渐变（多彩方案）；null = 纯色 accent。 */
  readonly accentGradient: string | null;
}

export const PALETTES: readonly PaletteDef[] = [
  {
    id: 'ocean',
    name: '海盐蓝',
    group: '浅色·冷调',
    desc: '系统蓝强调、冰蓝底带一点淡紫光，干净通透的 Apple 默认感',
    dark: false,
    swatches: ['#0966CF', '#7FB2F0', '#ECF1F8', '#172131'],
    tokens: {
      accent: '#0966CF',
      accentHover: '#0756B3',
      accentActive: '#054896',
      accentSoftBg: '#E5EFFC',
      bgLayout: '#EEF2F8',
      bgContainer: '#F8FAFD',
      siderBg: '#151E2C',
      textPrimary: '#162030',
      textSecondary: '#566172',
      borderSubtle: '#DDE4EE',
      surfaceSubtle: '#E8EEF6',
      glassTextSecondary: '#4D5869',
      glassTextTertiary: '#5F6A7C',
      glassFill: 'rgba(250, 252, 255, 0.56)',
      glassFillElevated: 'rgba(247, 250, 254, 0.76)',
      glassBorder: 'rgba(22, 32, 48, 0.13)',
      glassBorderSubtle: 'rgba(22, 32, 48, 0.08)',
    },
    accentGradient: null,
  },
  {
    id: 'terracotta',
    name: '陶土',
    group: '暖色',
    desc: '陶土橙强调、暖象牙白底（改版前的默认配色）',
    dark: false,
    swatches: ['#D97757', '#F5F4EF', '#29261B'],
    tokens: {
      accent: '#D97757',
      accentHover: '#C15F3C',
      accentActive: '#A94F31',
      accentSoftBg: '#FBEEE7',
      bgLayout: '#F5F4EF',
      bgContainer: '#FAF9F5',
      siderBg: '#26251F',
      textPrimary: '#29261B',
      textSecondary: '#6B675C',
      borderSubtle: '#E8E6DC',
      surfaceSubtle: '#F0EEE6',
      glassTextSecondary: '#5E5A4F',
      glassTextTertiary: '#77725F',
      glassFill: 'rgba(255, 253, 248, 0.56)',
      glassFillElevated: 'rgba(251, 250, 246, 0.74)',
      glassBorder: 'rgba(41, 38, 27, 0.13)',
      glassBorderSubtle: 'rgba(41, 38, 27, 0.08)',
    },
    accentGradient: null,
  },
  {
    id: 'mint',
    name: '薄荷',
    group: '浅色·冷调',
    desc: '青绿强调、薄荷与水蓝的环境光，清新透气',
    dark: false,
    swatches: ['#0A776B', '#5FD3B8', '#EAF4F0', '#132420'],
    tokens: {
      accent: '#0A776B',
      accentHover: '#07655B',
      accentActive: '#05544B',
      accentSoftBg: '#E1F3EE',
      bgLayout: '#EDF5F2',
      bgContainer: '#F7FBF9',
      siderBg: '#122320',
      textPrimary: '#132420',
      textSecondary: '#52625D',
      borderSubtle: '#D7E6E0',
      surfaceSubtle: '#E4EFEB',
      glassTextSecondary: '#495953',
      glassTextTertiary: '#5A6B65',
      glassFill: 'rgba(250, 254, 252, 0.56)',
      glassFillElevated: 'rgba(246, 251, 249, 0.76)',
      glassBorder: 'rgba(19, 36, 32, 0.13)',
      glassBorderSubtle: 'rgba(19, 36, 32, 0.08)',
    },
    accentGradient: null,
  },
  {
    id: 'violet',
    name: '星云紫',
    group: '浅色·彩调',
    desc: '紫色强调、淡紫叠粉的环境光，柔和又有个性',
    dark: false,
    swatches: ['#7344E8', '#C4A8FA', '#F0EDF8', '#1F1830'],
    tokens: {
      accent: '#7344E8',
      accentHover: '#6033D3',
      accentActive: '#5027B9',
      accentSoftBg: '#EFE9FD',
      bgLayout: '#F3F0FA',
      bgContainer: '#FAF8FE',
      siderBg: '#1E1830',
      textPrimary: '#1F1830',
      textSecondary: '#5E5872',
      borderSubtle: '#E4DEF1',
      surfaceSubtle: '#EDE9F7',
      glassTextSecondary: '#564F6B',
      glassTextTertiary: '#696280',
      glassFill: 'rgba(253, 252, 255, 0.56)',
      glassFillElevated: 'rgba(250, 248, 255, 0.76)',
      glassBorder: 'rgba(31, 24, 48, 0.13)',
      glassBorderSubtle: 'rgba(31, 24, 48, 0.08)',
    },
    accentGradient: null,
  },
  {
    id: 'rose',
    name: '樱花',
    group: '浅色·彩调',
    desc: '玫瑰粉强调、樱花粉与淡丁香的环境光，温柔',
    dark: false,
    swatches: ['#BD3465', '#F4A7C0', '#F8EEF1', '#2A1A21'],
    tokens: {
      accent: '#BD3465',
      accentHover: '#A52957',
      accentActive: '#8C1F49',
      accentSoftBg: '#FCE8EF',
      bgLayout: '#F9F1F4',
      bgContainer: '#FDF9FA',
      siderBg: '#2A1920',
      textPrimary: '#2A1A21',
      textSecondary: '#6A5961',
      borderSubtle: '#EEDEE4',
      surfaceSubtle: '#F5E9EE',
      glassTextSecondary: '#614F58',
      glassTextTertiary: '#75626B',
      glassFill: 'rgba(255, 252, 253, 0.56)',
      glassFillElevated: 'rgba(254, 249, 251, 0.76)',
      glassBorder: 'rgba(42, 26, 33, 0.13)',
      glassBorderSubtle: 'rgba(42, 26, 33, 0.08)',
    },
    accentGradient: null,
  },
  {
    id: 'graphite',
    name: '石墨',
    group: '中性',
    desc: '黑白灰单色、银色玻璃，强调色近黑，Apple Pro 式的专业克制',
    dark: false,
    swatches: ['#2C2C2E', '#8E8E93', '#EDEDF0', '#FFFFFF'],
    tokens: {
      accent: '#2C2C2E',
      accentHover: '#1C1C1E',
      accentActive: '#000000',
      accentSoftBg: '#E8E8EB',
      bgLayout: '#F2F2F4',
      bgContainer: '#FAFAFB',
      siderBg: '#1C1C1E',
      textPrimary: '#1D1D1F',
      textSecondary: '#5C5C61',
      borderSubtle: '#E1E1E4',
      surfaceSubtle: '#EBEBEE',
      glassTextSecondary: '#545459',
      glassTextTertiary: '#66666C',
      glassFill: 'rgba(252, 252, 253, 0.56)',
      glassFillElevated: 'rgba(249, 249, 250, 0.78)',
      glassBorder: 'rgba(29, 29, 31, 0.13)',
      glassBorderSubtle: 'rgba(29, 29, 31, 0.08)',
    },
    accentGradient: null,
  },
  {
    id: 'aurora',
    name: '极光',
    group: '多彩',
    desc: '蓝→紫→粉的极光渐变给主操作与选中态，环境光是克制的多色光斑',
    dark: false,
    swatches: ['#2F6BFF', '#7A4CF2', '#D33EB6', '#F0955A', '#F2F0F9'],
    tokens: {
      accent: '#6246EA',
      accentHover: '#5033D4',
      accentActive: '#4227B8',
      accentSoftBg: '#EEEAFD',
      bgLayout: '#F3F1FA',
      bgContainer: '#FAF9FE',
      siderBg: '#1B1830',
      textPrimary: '#1B1830',
      textSecondary: '#5B5770',
      borderSubtle: '#E2DEF0',
      surfaceSubtle: '#ECE9F6',
      glassTextSecondary: '#544F69',
      glassTextTertiary: '#67627E',
      glassFill: 'rgba(253, 252, 255, 0.56)',
      glassFillElevated: 'rgba(250, 249, 255, 0.76)',
      glassBorder: 'rgba(27, 24, 48, 0.13)',
      glassBorderSubtle: 'rgba(27, 24, 48, 0.08)',
    },
    accentGradient: 'linear-gradient(105deg, #2F6BFF 0%, #6A4DF4 34%, #B13FD0 66%, #E0457E 100%)',
  },
  {
    id: 'cyber',
    name: '霓虹',
    group: '科技·暗色',
    desc: '深海军蓝底、霓虹青 + 电光蓝，暗色玻璃与极淡的网格',
    dark: true,
    swatches: ['#22D3EE', '#3B82F6', '#0B1324', '#060A14'],
    tokens: {
      accent: '#22D3EE',
      accentHover: '#67E8F9',
      accentActive: '#06B6D4',
      accentSoftBg: '#0B2A38',
      bgLayout: '#070C18',
      bgContainer: '#0D1628',
      siderBg: '#050912',
      textPrimary: '#E4EEFF',
      textSecondary: '#93A3BD',
      borderSubtle: '#1B2940',
      surfaceSubtle: '#111C31',
      glassTextSecondary: '#9CAEC9',
      glassTextTertiary: '#8093B0',
      glassFill: 'rgba(22, 34, 58, 0.56)',
      glassFillElevated: 'rgba(13, 21, 39, 0.84)',
      glassBorder: 'rgba(125, 211, 252, 0.18)',
      glassBorderSubtle: 'rgba(125, 211, 252, 0.1)',
    },
    accentGradient: 'linear-gradient(105deg, #22D3EE 0%, #38BDF8 45%, #3B82F6 100%)',
  },
  {
    id: 'nebula',
    name: '深空',
    group: '科技·暗色',
    desc: '深紫黑底、品红到靛蓝的渐变光，多彩与暗色的结合',
    dark: true,
    swatches: ['#D946EF', '#8B5CF6', '#6366F1', '#0B0815'],
    tokens: {
      accent: '#C084FC',
      accentHover: '#D8B4FE',
      accentActive: '#A855F7',
      accentSoftBg: '#23193A',
      bgLayout: '#0B0815',
      bgContainer: '#140F24',
      siderBg: '#07050E',
      textPrimary: '#EFEAFC',
      textSecondary: '#A69EBF',
      borderSubtle: '#2A2340',
      surfaceSubtle: '#1A1430',
      glassTextSecondary: '#ADA5C6',
      glassTextTertiary: '#9088AB',
      glassFill: 'rgba(34, 25, 58, 0.56)',
      glassFillElevated: 'rgba(21, 15, 38, 0.86)',
      glassBorder: 'rgba(216, 180, 254, 0.18)',
      glassBorderSubtle: 'rgba(216, 180, 254, 0.1)',
    },
    accentGradient: 'linear-gradient(110deg, #D946EF 0%, #9D5CF6 48%, #6366F1 100%)',
  },
];

const BY_ID = new Map<string, PaletteDef>(PALETTES.map((palette) => [palette.id, palette]));

export function isPaletteId(value: unknown): value is PaletteId {
  return typeof value === 'string' && BY_ID.has(value);
}

/** 是否暗色方案（未知值一律 false = 浅色，与 @cpmo/core isDarkPalette 同口径）。 */
export function isDarkPalette(id: unknown): boolean {
  return typeof id === 'string' && (DARK_PALETTE_IDS as readonly string[]).includes(id);
}

/** 按 id 取方案；未知 id → 缺省方案（ocean）。 */
export function getPalette(id: unknown): PaletteDef {
  return (typeof id === 'string' ? BY_ID.get(id) : undefined) ?? (BY_ID.get(DEFAULT_PALETTE_ID) as PaletteDef);
}

// ─── 色值小工具（与演示台 boot.js 同一套算法） ─────────────────────────────────

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const kebab = (key: string): string => key.replace(/([a-z])([A-Z0-9])/g, '$1-$2').toLowerCase();

/** 只认具体色值：#RGB / #RRGGBB / #RRGGBBAA / rgb() / rgba()（逗号或空格写法）。 */
export function parseColor(text: unknown): Rgba | null {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (m) {
    let hex = m[1]!;
    if (hex.length === 3) hex = hex[0]! + hex[0]! + hex[1]! + hex[1]! + hex[2]! + hex[2]!;
    return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1 };
  }
  m = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*([\d.]+)(%?)\s*)?\)$/i.exec(value);
  if (m) {
    const color = { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : m[5] === '%' ? Number(m[4]) / 100 : Number(m[4]) };
    if (color.r > 255 || color.g > 255 || color.b > 255 || !(color.a >= 0 && color.a <= 1)) return null;
    return color;
  }
  return null;
}

const triple = (c: Rgba): string => `${c.r}, ${c.g}, ${c.b}`;
const same = (a: Rgba, b: Rgba): boolean => a.r === b.r && a.g === b.g && a.b === b.b;
const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const fromList = (list: readonly [number, number, number]): Rgba => ({ r: list[0], g: list[1], b: list[2], a: 1 });
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };

function toHsl(c: Rgba): { h: number; s: number; l: number } {
  const r = c.r / 255;
  const g = c.g / 255;
  const b = c.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return { h, s, l };
}

function fromHsl(hue: number, s: number, l: number): Rgba {
  const h = ((hue % 360) + 360) % 360;
  const k = (n: number): number => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number): number => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return { r: f(0), g: f(8), b: f(4), a: 1 };
}

function mix(a: Rgba, b: Rgba, t: number): Rgba {
  return { r: Math.round(a.r + (b.r - a.r) * t), g: Math.round(a.g + (b.g - a.g) * t), b: Math.round(a.b + (b.b - a.b) * t), a: 1 };
}

/** "r, g, b" → #RRGGBB（大写）。 */
export function rgbToHex(rgb: string): string {
  const parts = rgb.split(',').map((part) => Math.max(0, Math.min(255, Math.round(Number(part.trim())))));
  return `#${parts.map((n) => (Number.isFinite(n) ? n : 0).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

// ─── 派生 ────────────────────────────────────────────────────────────────────

/**
 * 强调色的深浅变体（产品里散落的陶土系色值；演示台 boot.js 的 SHADES）：按「新强调色 − 陶土」的色相 / 饱和度 / 明度差换算，
 * 强调色没变时逐字取原值。accentLight/Mid/Rim/Dark/Glow 是玻璃麦克风泡、accentDeep/Ember 是泡的暗部，accentInk 是 JSON 树键名这类深色字。
 */
const SHADES: Readonly<Record<string, readonly [number, number, number]>> = {
  accentLight: [228, 136, 104],
  accentMid: [215, 114, 82],
  accentRim: [214, 118, 86],
  accentDark: [192, 92, 60],
  accentGlow: [255, 206, 178],
  accentDeep: [120, 40, 15],
  accentEmber: [120, 42, 16],
  accentInk: [138, 74, 46],
};
/** 状态色浅底（只在暗色方案换深底，浅色方案不写、CSS 走原值；演示台 boot.js 的 TINTS）。 */
const TINTS: Readonly<Record<string, readonly [number, number, number]>> = {
  tintSideWarn: [253, 236, 205],
  tintWarning: [255, 243, 214],
  tintError: [254, 232, 232],
  tintSuccess: [233, 248, 238],
  tintAuth: [255, 248, 230],
  tintAsk: [240, 246, 251],
};
type Colors = Record<PaletteTokenKey, Rgba>;
/**
 * 标准档的中性挂钩（改造前散落在 antdTheme / 组件 / index.css / glass.css 里的暖中性色）：依赖的 token 全与陶土相同 → 原值，
 * 否则按同一关系从新方案换算（系数按陶土原值与其 token 的实际关系量出来）。写成 --cpm-pal-<kebab 键>（#RRGGBB）；
 * rgb: true 的要配透明度用，写成 --cpm-pal-<kebab 键>-rgb（"r, g, b"）。
 */
const NEUTRALS: ReadonlyArray<{ key: string; orig: readonly [number, number, number]; deps: readonly PaletteTokenKey[]; derive: (c: Colors) => Rgba; note: string; rgb?: true }> = [
  { key: 'textTertiary', orig: [139, 134, 116], deps: ['textSecondary', 'bgLayout'], derive: (c) => mix(c.textSecondary, c.bgLayout, 0.22), note: 'antd colorTextTertiary #8B8674' },
  { key: 'borderControl', orig: [219, 216, 204], deps: ['borderSubtle', 'textPrimary'], derive: (c) => mix(c.borderSubtle, c.textPrimary, 0.075), note: 'antd colorBorder #DBD8CC（输入框 / 默认按钮描边）' },
  { key: 'sidebarBg', orig: [236, 234, 225], deps: ['bgLayout', 'textPrimary'], derive: (c) => mix(c.bgLayout, c.textPrimary, 0.05), note: '标准侧栏底 #ECEAE1（AppShell）' },
  { key: 'lineStrong', orig: [217, 213, 200], deps: ['bgLayout', 'textPrimary'], derive: (c) => mix(c.bgLayout, c.textPrimary, 0.15), note: '侧栏分隔线 / 未选中勾选框 / 灰点 #D9D5C8' },
  { key: 'surfaceStrong', orig: [230, 227, 216], deps: ['surfaceSubtle', 'textPrimary'], derive: (c) => mix(c.surfaceSubtle, c.textPrimary, 0.055), note: '设置页组内 tab 悬停 #E6E3D8（index.css）' },
  { key: 'audioSilent', orig: [237, 236, 229], deps: ['bgLayout', 'textPrimary'], derive: (c) => mix(c.bgLayout, c.textPrimary, 0.04), note: '五轨时间轴 · 静音档 #EDECE5' },
  { key: 'siderTrigger', orig: [29, 28, 23], deps: ['siderBg'], derive: (c) => mix(c.siderBg, BLACK, 0.24), note: 'antd Layout triggerBg #1D1C17' },
  { key: 'siderSub', orig: [31, 30, 25], deps: ['siderBg'], derive: (c) => mix(c.siderBg, BLACK, 0.18), note: 'antd Menu darkSubMenuItemBg #1F1E19' },
  { key: 'videoBg', orig: [29, 28, 24], deps: ['siderBg'], derive: (c) => mix(c.siderBg, BLACK, 0.24), note: '视频小窗外框 #1D1C18' },
  { key: 'videoWell', orig: [42, 40, 34], deps: ['siderBg'], derive: (c) => mix(c.siderBg, WHITE, 0.018), note: '视频画面底 #2A2822（小窗 / 会话舱预览）' },
  { key: 'smoke', orig: [38, 36, 30], deps: ['siderBg', 'textPrimary'], derive: (c) => mix(c.siderBg, c.textPrimary, 0.06), note: '烟色深玻璃 rgba(38, 36, 30, …)（Tooltip / antd colorBgSpotlight）', rgb: true },
];

/**
 * 状态保留色（正常 / 警告 / 严重）的一套取值：tokens.ts 的 STATUS_* 在模块载入时按当前方案的明暗取（只分明暗，不分方案）。
 * 字与实心点分开两档，是因为暗底上字要更亮一档才够对比度，而实心小圆点 / 进度条用饱和的一档更像「灯」。
 */
export interface StatusColors {
  /** 字 / 图标色（STATUS_OK / STATUS_WARNING / STATUS_CRITICAL）。 */
  readonly ok: string;
  readonly warning: string;
  readonly critical: string;
  /** 实心点 / 进度条 / 时间轴标记这类上面不压字的填充（STATUS_*_FILL）。 */
  readonly okFill: string;
  readonly warningFill: string;
  readonly criticalFill: string;
  /** 浅底：提示条 / diff 行 / 卡片底（STATUS_*_BG）。 */
  readonly okBg: string;
  readonly warningBg: string;
  readonly criticalBg: string;
}

/** 浅色方案（含陶土）= 改造前的原值：深一档压在浅底上，实心点与字同色。 */
export const STATUS_LIGHT: StatusColors = {
  ok: '#15803d',
  warning: '#b45309',
  critical: '#b91c1c',
  okFill: '#15803d',
  warningFill: '#b45309',
  criticalFill: '#b91c1c',
  okBg: '#f0fdf4',
  warningBg: '#fffbeb',
  criticalBg: '#fef2f2',
};

/**
 * 暗色方案（cyber / nebula）：亮一档压在深底上，语义色相不变。取值 = 以前 palettes.css 在玻璃档暗色方案里按内联色值调亮的那几个值
 * （字 400 档、实心 500 档、浅底 = 500 档 12%），所以两档一致，玻璃档观感不变；那几条按内联色值认元素的规则随之删掉。
 */
export const STATUS_DARK: StatusColors = {
  ok: '#4ade80',
  warning: '#fbbf24',
  critical: '#f87171',
  okFill: '#22c55e',
  warningFill: '#f59e0b',
  criticalFill: '#ef4444',
  okBg: 'rgba(34, 197, 94, 0.12)',
  warningBg: 'rgba(245, 158, 11, 0.12)',
  criticalBg: 'rgba(239, 68, 68, 0.12)',
};

/** derivePalette 的产出：首帧缓存、window.__CPM_PALETTE__ 与 JS 常量都用它。 */
export interface DerivedPalette {
  readonly v: 1;
  readonly id: PaletteId;
  readonly dark: boolean;
  readonly accentGradient: string | null;
  /** 17 个 token（原样；不合法的按陶土原值补齐）。 */
  readonly tokens: PaletteTokens;
  /** 每个 token 与派生色的 "r, g, b"（JS 里拼 rgba / 转 hex 用）。 */
  readonly rgb: Readonly<Record<string, string>>;
  /** 写到 :root 的 CSS 变量（全部 --cpm-pal-* 前缀；清单见 PALETTE_VAR_NAMES）。 */
  readonly vars: Readonly<Record<string, string>>;
  /** 状态保留色（按明暗取 STATUS_LIGHT / STATUS_DARK；只给 JS 常量用，不进首帧缓存，也不写 CSS 变量）。 */
  readonly status: StatusColors;
}

/** 与演示台 --demo-* 一一对应的派生色（只换前缀）。 */
const DEMO_DERIVED = ['accentLight', 'accentMid', 'accentRim', 'accentDark', 'accentGlow', 'accentDeep', 'accentEmber', 'accentInk', 'accentTint', 'accentPale', 'shadow', 'surfaceHi'] as const;

const cache = new WeakMap<PaletteDef, DerivedPalette>();

/**
 * 方案 → 派生色 + CSS 变量（纯函数，按 id 记忆化）。
 *
 * CSS 变量清单：
 * - `--cpm-pal-<kebab 键名>` 与 `--cpm-pal-<kebab 键名>-rgb`（17 个 token）
 * - `--cpm-pal-accent-{light,mid,rim,dark,glow,deep,ember,ink,tint,pale}-rgb`、`--cpm-pal-shadow-rgb`（暗色方案为黑，否则 = 主文字）、
 *   `--cpm-pal-surface-hi-rgb`（白色面；暗色方案 = 卡片底→主文字 16%）
 * - `--cpm-pal-accent-gradient`（accentGradient；null 时 = accent 纯色）、`--cpm-pal-color-scheme`（light | dark）
 * - 按需写的挂钩（照搬 boot.js）：`--cpm-pal-glass-base`（页面底与陶土不同时）、`--cpm-pal-panel-rgb`（卡片底与陶土不同时）、
 *   `--cpm-pal-tint-{side-warn,warning,error,success,auth,ask}-rgb`、`--cpm-pal-elevated-rgb`（浮层底 = 卡片底→主文字 10%）（只在暗色方案）
 * - 标准档中性挂钩（本仓新增，恒写）：`--cpm-pal-{text-tertiary,border-control,sidebar-bg,line-strong,surface-strong,audio-silent,
 *   sider-trigger,sider-sub,video-bg,video-well}`（#RRGGBB）、`--cpm-pal-smoke-rgb`（烟色深玻璃）与
 *   `--cpm-pal-ink-rgb`（「黑色字」：浅色方案 0, 0, 0，暗色方案 = 主文字）
 * - `--cpm-pal-ambient-{1..4}-rgb` 不在这里（由 palettes.css 按方案写）。
 */
export function derivePalette(palette: PaletteDef): DerivedPalette {
  const hit = cache.get(palette);
  if (hit !== undefined) return hit;
  const base = getPalette(ORIGINAL_PALETTE_ID).tokens;
  const dark = palette.dark === true;
  const tokens = {} as Record<PaletteTokenKey, string>;
  const colors = {} as Colors;
  const baseColors = {} as Colors;
  for (const key of PALETTE_TOKEN_KEYS) {
    const given = parseColor(palette.tokens[key]);
    baseColors[key] = parseColor(base[key]) as Rgba;
    colors[key] = given ?? baseColors[key];
    tokens[key] = given !== null ? palette.tokens[key].trim() : base[key];
  }
  const rgb: Record<string, string> = {};
  for (const key of PALETTE_TOKEN_KEYS) rgb[key] = triple(colors[key]);
  // 强调色变体：色相 / 饱和度 / 明度差换算；强调色没变时逐字取原值
  const accentSame = same(colors.accent, baseColors.accent);
  const hb = toHsl(baseColors.accent);
  const hn = toHsl(colors.accent);
  for (const [key, orig] of Object.entries(SHADES)) {
    if (accentSame) {
      rgb[key] = triple(fromList(orig));
      continue;
    }
    const hs = toHsl(fromList(orig));
    rgb[key] = triple(fromHsl(hs.h + (hn.h - hb.h), clamp01(hb.s > 0 ? hs.s * (hn.s / hb.s) : hn.s), clamp01(hs.l + (hn.l - hb.l))));
  }
  const tintSame = accentSame && same(colors.accentSoftBg, baseColors.accentSoftBg);
  rgb.accentTint = tintSame ? '244, 204, 186' : triple(mix(colors.accentSoftBg, colors.accent, 0.27));
  rgb.accentPale = tintSame && same(colors.bgContainer, baseColors.bgContainer) ? '253, 246, 242' : triple(mix(colors.accentSoftBg, colors.bgContainer, 0.5));
  rgb.shadow = dark ? '0, 0, 0' : rgb.textPrimary!;
  rgb.surfaceHi = dark ? triple(mix(colors.bgContainer, colors.textPrimary, 0.16)) : '255, 255, 255';

  const vars: Record<string, string> = {};
  const put = (name: string, value: string): void => {
    vars[`--cpm-pal-${name}`] = value;
  };
  for (const key of PALETTE_TOKEN_KEYS) {
    put(kebab(key), tokens[key]);
    put(`${kebab(key)}-rgb`, rgb[key]!);
  }
  for (const key of DEMO_DERIVED) put(`${kebab(key)}-rgb`, rgb[key]!);
  const gradient = typeof palette.accentGradient === 'string' && palette.accentGradient.trim() !== '' && !/[;{}<]/.test(palette.accentGradient) ? palette.accentGradient.trim() : null;
  put('accent-gradient', gradient ?? tokens.accent);
  put('color-scheme', dark ? 'dark' : 'light');
  // 挂钩（照搬 boot.js：原样时不写，CSS 走原值）
  if (!same(colors.bgLayout, baseColors.bgLayout)) {
    const hl = toHsl(colors.bgLayout);
    rgb.glassBase = triple(dark ? colors.bgLayout : fromHsl(hl.h, clamp01(hl.s * 1.25), clamp01(hl.l - 0.035)));
    put('glass-base', `rgb(${rgb.glassBase})`);
  }
  if (!same(colors.bgContainer, baseColors.bgContainer)) {
    rgb.panel = rgb.bgContainer!;
    put('panel-rgb', rgb.panel);
  }
  if (dark) {
    for (const [key, orig] of Object.entries(TINTS)) {
      const ht = toHsl(fromList(orig));
      rgb[key] = triple(fromHsl(ht.h, Math.min(ht.s, 0.32), 0.2));
      put(`${kebab(key)}-rgb`, rgb[key]!);
    }
    // 浮层底（下拉 / 选择框下拉 / 气泡卡片 / 全局提示 / 通知；玻璃档另含弹窗 / 抽屉）：卡片底往主文字抬 10%。
    // 暗底上投影看不出来，浮层只能靠抬亮和页面、卡片分开；Tooltip 再亮一档用 surfaceHi（16%）。对比度见 test/overlay-contrast.test.ts
    rgb.elevated = triple(mix(colors.bgContainer, colors.textPrimary, 0.1));
    put('elevated-rgb', rgb.elevated);
  }
  // 标准档中性挂钩（恒写；依赖与陶土相同 → 原值）
  for (const item of NEUTRALS) {
    const unchanged = item.deps.every((key) => same(colors[key], baseColors[key]));
    rgb[item.key] = triple(unchanged ? fromList(item.orig) : item.derive(colors));
    if (item.rgb) put(`${kebab(item.key)}-rgb`, rgb[item.key]!);
    else put(kebab(item.key), rgbToHex(rgb[item.key]!));
  }
  rgb.ink = dark ? rgb.textPrimary! : '0, 0, 0';
  put('ink-rgb', rgb.ink);
  // 深色侧栏（antd Menu dark）上的字：浅色方案 = 卡片底色（原值），暗色方案 = 主文字
  rgb.siderInk = dark ? rgb.textPrimary! : rgb.bgContainer!;

  const derived: DerivedPalette = { v: 1, id: palette.id, dark, accentGradient: gradient, tokens, rgb, vars, status: dark ? STATUS_DARK : STATUS_LIGHT };
  cache.set(palette, derived);
  return derived;
}

// ─── 运行时：当前方案（首帧脚本摆的 window.__CPM_PALETTE__） ─────────────────────

declare global {
  interface Window {
    /** 首帧脚本摆的当前方案对象（CachedPalette 形状）；app 模块载入前就位。 */
    __CPM_PALETTE__?: unknown;
  }
}

/**
 * 此刻生效的方案：按 globalThis.__CPM_PALETTE__.id 在本表里重新派生；没有方案对象 / id 不认识 → null
 * （调用方逐字用原值 = 陶土，与 CSS 兜底一致）。缓存里的色值只管首帧，JS 一律以本表为准。
 */
export function activePalette(raw: unknown = readGlobalPalette()): DerivedPalette | null {
  const id = typeof raw === 'object' && raw !== null ? (raw as { id?: unknown }).id : undefined;
  return isPaletteId(id) ? derivePalette(getPalette(id)) : null;
}

function readGlobalPalette(): unknown {
  try {
    return (globalThis as { __CPM_PALETTE__?: unknown }).__CPM_PALETTE__;
  } catch {
    return undefined;
  }
}

// ─── 首帧缓存（localStorage）：index.html 的内联脚本读它 ──────────────────────────

/** 首帧缓存键（localStorage）：值 = serializePalette(derivePalette(方案))，index.html 首帧脚本读它。 */
export const PALETTE_CACHE_KEY = 'cpm-harness.palette.v1';
/** 首帧脚本写 CSS 变量用的 <style> 标记属性。 */
export const PALETTE_STYLE_ATTR = 'data-cpm-palette-vars';

/** 缓存 / window.__CPM_PALETTE__ 的形状（derivePalette 去掉 rgb；JS 需要的派生色按 id 重新算）。 */
export interface CachedPalette {
  v: 1;
  id: string;
  dark: boolean;
  accentGradient: string | null;
  tokens: Record<string, string>;
  vars: Record<string, string>;
}

export function toCachedPalette(derived: DerivedPalette): CachedPalette {
  return { v: 1, id: derived.id, dark: derived.dark, accentGradient: derived.accentGradient, tokens: { ...derived.tokens }, vars: { ...derived.vars } };
}

export function serializePalette(derived: DerivedPalette): string {
  return JSON.stringify(toCachedPalette(derived));
}

const VAR_NAME = /^--cpm-pal-[a-z0-9-]+$/;
const VAR_VALUE_BAD = /[;{}<>\\]/;

/** 缓存文本 → CachedPalette（与首帧脚本同口径：版本 / 形状不符回 null）。 */
export function parseCachedPalette(text: string | null): CachedPalette | null {
  if (text === null || text === '') return null;
  try {
    const value = JSON.parse(text) as Partial<CachedPalette> | null;
    if (value === null || typeof value !== 'object' || value.v !== 1 || typeof value.id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(value.id)) return null;
    if (typeof value.vars !== 'object' || value.vars === null) return null;
    return {
      v: 1,
      id: value.id,
      dark: value.dark === true,
      accentGradient: typeof value.accentGradient === 'string' ? value.accentGradient : null,
      tokens: typeof value.tokens === 'object' && value.tokens !== null ? value.tokens : {},
      vars: value.vars,
    };
  } catch {
    return null;
  }
}

/** :root 上的变量声明（与首帧脚本同口径：只收 --cpm-pal-* 名字、挡掉能跳出声明的字符；暗色方案加 color-scheme: dark）。 */
export function paletteStyleText(cached: Pick<CachedPalette, 'dark' | 'vars'>): string {
  let css = '';
  for (const [name, value] of Object.entries(cached.vars)) {
    if (VAR_NAME.test(name) && typeof value === 'string' && !VAR_VALUE_BAD.test(value)) css += `${name}:${value};`;
  }
  if (cached.dark === true) css += 'color-scheme:dark;';
  // :where() 零优先级：palettes.css 用 [data-cpm-palette='x'] 能覆盖任何一个，不看样式表先后
  return `:where(:root){${css}}`;
}
