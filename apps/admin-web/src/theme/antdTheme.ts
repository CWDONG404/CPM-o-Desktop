/**
 * AntD ConfigProvider 主题（原值 = Claude 风暖色 / 陶土）：所有 AntD 组件级换肤集中在这里，
 * 页面与组件只感知 tokens.ts 的具名 token。
 *
 * - colorPrimary 强调色只经由主按钮/选中态/链接生效（AntD 内部派生）；
 *   hover/active 显式钉住方案给定的深一档强调色，不用 AntD 自动加亮；
 * - 侧栏走 Menu dark 系列 token（Sider 结构不动，只换 token 值）；
 * - 圆角：常规 10（borderRadius），大件 14（卡片/弹层走 borderRadiusLG）。
 * - AntD 用 tinycolor 从 token 派生色：这里一律用具体色值（*_RAW / 方案派生色；var() 进不了派生计算）。
 * - 配色（theme/palettes.ts）：色值在模块载入时按当前方案定（与 tokens.ts 同一个 activePalette()）；没有方案对象时
 *   逐字用原值——陶土方案下两套主题与改造前逐字节相同。暗色方案（cyber / nebula）两套主题都加 darkAlgorithm，
 *   并给中性色种子（colorBgBase / colorTextBase = 方案的页面底 / 主文字），没显式给的派生色也按方案走；
 *   强调色很亮（暗色方案的霓虹青 / 淡紫）时主按钮上的字改用深色（colorTextLightSolid），白字对比度不够。
 * - antdGlassTheme：液态玻璃模式（AppearanceConfigProvider 按外观状态切换）。表面半透明、边框换成主文字色低不透明度，
 *   浮层（Modal/Drawer/Dropdown/Popover/Select/Notification/Message）的模糊与高光在 glass.css。
 *   其中的暖墨 / 白色半透明值按上下文换成方案色（与演示台改写规则同口径）：阴影 / 遮罩 → shadow（暗色方案为黑）、
 *   填充 / 表头 / 轨道 → 主文字、白色面 → surfaceHi（暗色方案 = 抬亮的卡片底）、烟色 Tooltip → smoke。
 * - 暗色方案的 Tooltip / 浮层另见 STANDARD_DARK_POPUPS 上方的说明：Tooltip 字色不跟 colorTextLightSolid（亮强调色上的深色字）走。
 */
import { theme, type ThemeConfig } from 'antd';
import { activePalette, parseColor, rgbToHex } from './palettes';
import {
  ACCENT,
  ACCENT_ACTIVE,
  ACCENT_HOVER,
  BG_CONTAINER_RAW,
  BG_LAYOUT_RAW,
  BORDER_CONTROL,
  BORDER_SUBTLE_RAW,
  RADIUS_BASE,
  RADIUS_CARD,
  SIDER_BG,
  SURFACE_SUBTLE_RAW,
  TEXT_PRIMARY_RAW,
  TEXT_SECONDARY_RAW,
  TEXT_TERTIARY,
} from './tokens';

const PALETTE = activePalette();
const DARK = PALETTE?.dark === true;
/** 方案派生色的 "r, g, b"（没有方案时用原值）。 */
const rgbOf = (key: string, raw: string): string => PALETTE?.rgb[key] ?? raw;
/** 方案派生色转 #RRGGBB；与原值同色时逐字返回原值。 */
const hexOf = (key: string, raw: string): string => {
  const rgb = PALETTE?.rgb[key];
  if (rgb === undefined) return raw;
  const hex = rgbToHex(rgb);
  return hex.toLowerCase() === raw.toLowerCase() ? raw : hex;
};
const tokenOf = (key: 'glassTextSecondary' | 'glassTextTertiary' | 'glassFill' | 'glassFillElevated' | 'glassBorder' | 'glassBorderSubtle', raw: string): string => PALETTE?.tokens[key] ?? raw;

/** 相对亮度（WCAG）。 */
function luminance(color: string): number {
  const c = parseColor(color);
  if (c === null) return 0;
  const lin = (v: number): number => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}
/** 暗色方案里强调色很亮（白字对比度 < 3:1）：主按钮 / 选中项上的字用页面底色（深）。浅色方案不动（保持 AntD 缺省白字）。 */
const LIGHT_SOLID_TEXT = DARK && (1.05 / (luminance(ACCENT) + 0.05) < 3) ? BG_LAYOUT_RAW : undefined;
/** 深色侧栏（Menu dark）上的字：浅色方案 = 卡片底色（原值 250, 249, 245），暗色方案 = 主文字。 */
const SIDER_INK = rgbOf('siderInk', '250, 249, 245');
/** 白色面（暗色方案 = 抬亮的卡片底：卡片底→主文字 16%）。 */
const SURFACE_HI = rgbOf('surfaceHi', '255, 255, 255');
/** 暗色方案的浮层底（卡片底→主文字 10%，palettes.ts derivePalette 的 elevated）；浅色方案没有。 */
const ELEVATED = DARK && PALETTE?.rgb.elevated !== undefined ? rgbToHex(PALETTE.rgb.elevated) : undefined;

/**
 * 暗色方案的 Tooltip 与浮层（浅色方案一个键都不写：两套主题与改造前逐字节相同）：
 * - LIGHT_SOLID_TEXT 是「强调色实底上的字」（主按钮 / 选中项），可 AntD 的 Tooltip 也拿 colorTextLightSolid 当字色（tooltipColor），
 *   暗色方案里它是深色页面底：近黑气泡上压深色字，实测 1.03:1，什么都看不见。Tooltip 在组件级把字色钉回主文字，
 *   底色换抬亮一档的 surfaceHi——比页面亮、和页面分得开（玻璃档的底色在 palettes.css 的 --pal-tooltip，读同一个派生变量）。
 * - 暗色算法下投影看不出来，浮层底又和卡片同色（colorBgElevated = 卡片底）：下拉 / 选择框下拉 / 气泡卡片（含 Popconfirm）/
 *   全局提示 / 通知和页面、卡片糊成一片。这几个组件改用浮层底 elevated；弹窗 / 抽屉有遮罩隔开，不动。
 *   玻璃档这几个浮层的底由 glass.css / palettes.css 画（--pal-overlay），不吃这里的实色。
 * 对比度（正文 ≥ 4.5:1、浮层与页面 / 卡片可区分）由 test/overlay-contrast.test.ts 逐方案守。
 */
const DARK_TOOLTIP_TEXT = DARK ? { colorTextLightSolid: TEXT_PRIMARY_RAW } : {};
const STANDARD_DARK_POPUPS: NonNullable<ThemeConfig['components']> =
  ELEVATED === undefined
    ? {}
    : {
        Tooltip: { ...DARK_TOOLTIP_TEXT, colorBgSpotlight: rgbToHex(SURFACE_HI) },
        Dropdown: { colorBgElevated: ELEVATED },
        Select: { colorBgElevated: ELEVATED },
        Popover: { colorBgElevated: ELEVATED },
        Message: { colorBgElevated: ELEVATED },
        Notification: { colorBgElevated: ELEVATED },
      };

/** 正文无衬线（中文 PingFang 优先；display 文楷只在标题局部使用，不进全局）。 */
const FONT_BODY =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif";

export const antdTheme: ThemeConfig = {
  ...(DARK ? { algorithm: theme.darkAlgorithm } : {}),
  token: {
    ...(DARK ? { colorBgBase: BG_LAYOUT_RAW, colorTextBase: TEXT_PRIMARY_RAW } : {}),
    ...(LIGHT_SOLID_TEXT !== undefined ? { colorTextLightSolid: LIGHT_SOLID_TEXT } : {}),
    colorPrimary: ACCENT,
    colorPrimaryHover: ACCENT_HOVER,
    colorPrimaryActive: ACCENT_ACTIVE,
    colorLink: ACCENT,
    colorLinkHover: ACCENT_HOVER,
    colorLinkActive: ACCENT_ACTIVE,
    colorInfo: ACCENT,
    colorBgLayout: BG_LAYOUT_RAW,
    colorBgContainer: BG_CONTAINER_RAW,
    colorBgElevated: BG_CONTAINER_RAW,
    colorText: TEXT_PRIMARY_RAW,
    colorTextSecondary: TEXT_SECONDARY_RAW,
    colorTextTertiary: TEXT_TERTIARY,
    colorBorder: BORDER_CONTROL,
    colorBorderSecondary: BORDER_SUBTLE_RAW,
    colorSplit: BORDER_SUBTLE_RAW,
    borderRadius: RADIUS_BASE,
    borderRadiusSM: 8,
    borderRadiusLG: RADIUS_CARD,
    fontFamily: FONT_BODY,
  },
  components: {
    Layout: {
      siderBg: SIDER_BG,
      triggerBg: hexOf('siderTrigger', '#1D1C17'),
      headerBg: BG_CONTAINER_RAW,
      bodyBg: BG_LAYOUT_RAW,
    },
    Menu: {
      darkItemBg: SIDER_BG,
      darkSubMenuItemBg: hexOf('siderSub', '#1F1E19'),
      darkPopupBg: SIDER_BG,
      darkItemColor: `rgba(${SIDER_INK}, 0.72)`,
      darkItemHoverColor: hexOf('siderInk', '#FAF9F5'),
      darkItemHoverBg: `rgba(${SIDER_INK}, 0.08)`,
      darkItemSelectedBg: ACCENT,
      darkItemSelectedColor: LIGHT_SOLID_TEXT ?? '#FFFFFF',
      darkGroupTitleColor: `rgba(${SIDER_INK}, 0.45)`,
    },
    Table: {
      headerBg: SURFACE_SUBTLE_RAW,
      headerColor: TEXT_PRIMARY_RAW,
    },
    ...STANDARD_DARK_POPUPS,
  },
};

/**
 * 玻璃模式的文字色（在半透明面上压到 WCAG AA）：次要文字比标准深一档——
 * 最暗的环境光斑（陶土光晕中心）上实测 ≥4.5:1，见 glass.css 顶部对比度记录（其余方案的值见 palettes.json）。
 */
export const GLASS_TEXT_SECONDARY = tokenOf('glassTextSecondary', '#5E5A4F');
export const GLASS_TEXT_TERTIARY = tokenOf('glassTextTertiary', '#77725F');
/** 玻璃面（卡片/输入/默认按钮）：暖白半透明；浮层底更实一些，模糊在 glass.css。 */
export const GLASS_FILL = tokenOf('glassFill', 'rgba(255, 253, 248, 0.56)');
export const GLASS_FILL_ELEVATED = tokenOf('glassFillElevated', 'rgba(251, 250, 246, 0.74)');
/** 主文字色描边 / 分隔（黑色描边在暖玻璃上发灰，改用 TEXT_PRIMARY 色相的低不透明度）。 */
export const GLASS_BORDER = tokenOf('glassBorder', 'rgba(41, 38, 27, 0.13)');
export const GLASS_BORDER_SUBTLE = tokenOf('glassBorderSubtle', 'rgba(41, 38, 27, 0.08)');

/** 玻璃档里散落的半透明色（原值见右侧注释，陶土下逐字不变）。 */
const INK = rgbOf('textPrimary', '41, 38, 27'); // 暖墨：填充 / 表头 / 轨道
const SHADOW = rgbOf('shadow', '41, 38, 27'); // 阴影 / 遮罩（暗色方案为黑）
const SMOKE = rgbOf('smoke', '38, 36, 30'); // 烟色深玻璃（Tooltip）
/** 玻璃档 Tooltip 底：浅色方案 = 烟色深玻璃（白字）；暗色方案 = 抬亮的卡片底（主文字），与 palettes.css 的 --pal-tooltip 同色同 alpha。 */
const GLASS_TOOLTIP_BG = DARK ? `rgba(${SURFACE_HI}, 0.92)` : `rgba(${SMOKE}, 0.82)`;
const FILL = rgbOf('glassFill', '255, 253, 248'); // 暖白玻璃面

export const antdGlassTheme: ThemeConfig = {
  ...(DARK ? { algorithm: theme.darkAlgorithm } : {}),
  token: {
    ...antdTheme.token,
    colorBgLayout: 'transparent',
    colorBgContainer: GLASS_FILL,
    colorBgElevated: GLASS_FILL_ELEVATED,
    colorBgSpotlight: GLASS_TOOLTIP_BG,
    colorBgMask: `rgba(${SHADOW}, 0.2)`,
    colorTextSecondary: GLASS_TEXT_SECONDARY,
    colorTextTertiary: GLASS_TEXT_TERTIARY,
    colorTextDescription: GLASS_TEXT_SECONDARY,
    colorBorder: GLASS_BORDER,
    colorBorderSecondary: GLASS_BORDER_SUBTLE,
    colorSplit: GLASS_BORDER_SUBTLE,
    colorFillAlter: `rgba(${INK}, 0.03)`,
    colorFillQuaternary: `rgba(${INK}, 0.035)`,
    colorFillTertiary: `rgba(${INK}, 0.05)`,
    colorFillSecondary: `rgba(${INK}, 0.075)`,
    boxShadow: `0 1px 2px rgba(${SHADOW}, 0.05), 0 8px 24px rgba(${SHADOW}, 0.08)`,
    boxShadowSecondary: `0 1px 2px rgba(${SHADOW}, 0.05), 0 14px 40px rgba(${SHADOW}, 0.14)`,
    boxShadowTertiary: `0 1px 2px rgba(${SHADOW}, 0.04), 0 4px 14px rgba(${SHADOW}, 0.06)`,
  },
  components: {
    // 标准档的暗色浮层实色（STANDARD_DARK_POPUPS）不带过来：玻璃档的浮层底在 glass.css / palettes.css
    Layout: { ...antdTheme.components?.Layout, headerBg: 'transparent', bodyBg: 'transparent' },
    Menu: antdTheme.components?.Menu,
    Table: {
      headerBg: `rgba(${INK}, 0.035)`,
      headerColor: TEXT_PRIMARY_RAW,
      rowHoverBg: `rgba(${SURFACE_HI}, 0.45)`,
      headerSplitColor: GLASS_BORDER_SUBTLE,
    },
    Card: { colorBgContainer: `rgba(${FILL}, 0.5)` },
    Segmented: {
      trackBg: `rgba(${INK}, 0.06)`,
      itemSelectedBg: `rgba(${SURFACE_HI}, 0.82)`,
      itemHoverBg: `rgba(${SURFACE_HI}, 0.35)`,
    },
    Tabs: { cardBg: `rgba(${INK}, 0.04)` },
    Modal: { contentBg: GLASS_FILL_ELEVATED, headerBg: 'transparent', footerBg: 'transparent' },
    Tooltip: { ...DARK_TOOLTIP_TEXT, colorBgSpotlight: GLASS_TOOLTIP_BG },
    Switch: { handleBg: '#FFFFFF' },
  },
};
