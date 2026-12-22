/**
 * Claude 风暖色视觉 token（UI 规范 §3/§4：颜色走具名 token，页面内禁止散落裸色值；
 * §二例外条款生效：需求方点名 Claude/Anthropic 视觉语言，brief 原话优先）。
 *
 * - 强调色只有一个（随配色，原值陶土橙），只用于主按钮/选中态/链接与签名元素；
 * - 状态色（正常/警告/严重）是保留色，只用于健康态与告警，必须配图标+文字；
 * - 委派段类别色（身份）取 Okabe-Ito 色盲安全序列的子集，固定顺序分配、
 *   永不循环复用，且刻意避开状态色色相（绿/红不入系列）——换主题不换系列色。
 */

import { STATUS_LIGHT, activePalette, parseColor, rgbToHex, type PaletteTokenKey } from './palettes';

/**
 * 配色（theme/palettes.ts）：下面的色常量在模块载入时按当前方案取值——首帧脚本在 app 模块载入前摆好
 * window.__CPM_PALETTE__，activePalette() 按它的 id 在方案表里重新派生；换配色 = 写配置后整页重载，页面生命周期内常量不变。
 * 取不到方案（单测环境没有 window 的方案对象、首帧脚本没跑）时逐字用改造前的原值（= 陶土 terracotta）：
 * - 单测里的原值断言保持稳定（test/theme-tokens.test.ts）；
 * - 与 CSS 兜底一致：样式里的 var(--cpm-pal-*, 原值) 在没有配色变量时也是陶土，JS 与 CSS 不会一边一个颜色；
 * - 陶土方案本身的 token 与这些原值逐字相同，所以「陶土 + 标准档」的常量与改造前逐字节一致。
 * 浏览器里首帧脚本保证一定有方案对象（没缓存时是缺省的 ocean），这里的原值兜底只在上面两种情况下出现。
 * 名字 / 类型保持不变（全仓直接用这些常量的地方不用改）；原来的字面量类型放宽成 string。
 */
const PALETTE = activePalette();
const tok = (key: PaletteTokenKey, raw: string): string => PALETTE?.tokens[key] ?? raw;
/** 当前方案某个（派生）色的 "r, g, b"；没有方案时用原值。 */
const rgbOf = (key: string, raw: string): string => PALETTE?.rgb[key] ?? raw;
/** 派生色转 #RRGGBB；与原值同色时逐字返回原值（写法都不动）。 */
const derived = (key: string, raw: string): string => {
  const rgb = PALETTE?.rgb[key];
  if (rgb === undefined) return raw;
  const hex = rgbToHex(rgb);
  const a = parseColor(hex);
  const b = parseColor(raw);
  return a !== null && b !== null && a.r === b.r && a.g === b.g && a.b === b.b ? raw : hex;
};

/**
 * 可换肤 token（液态玻璃主题）：背景 / 表面 / 边框 / 文字写成 `var(--cpm-xxx, <原值>)`——
 * 标准界面不定义这些变量，取 fallback = 原值（= 当前配色的值），glass.css 在 `[data-cpm-theme="glass"]` 下覆盖。
 * var() 只在 CSS 语境生效：参与 JS 拼接（`${X}80`）、canvas、SVG 表现属性（fill= / stroke=）、
 * AntD 主题 token（内部用 tinycolor 派生色）的地方一律用 *_RAW（审计清单见 test/theme-tokens.test.ts）。
 */
export const THEME_VARS = {
  BG_LAYOUT: '--cpm-bg-layout',
  BG_CONTAINER: '--cpm-bg-container',
  TEXT_PRIMARY: '--cpm-text-primary',
  TEXT_SECONDARY: '--cpm-text-secondary',
  BORDER_SUBTLE: '--cpm-border-subtle',
  SURFACE_SUBTLE: '--cpm-surface-subtle',
  ACCENT_SOFT_BG: '--cpm-accent-soft-bg',
} as const;

/** `var(--name, raw)`：主题变量 + 标准原值兜底。 */
export const themeVar = (name: string, raw: string): string => `var(${name}, ${raw})`;

/** 唯一强调色（随配色；原值陶土橙）。强调色两主题一致，保持具体色值。 */
export const ACCENT = tok('accent', '#D97757');
/** 强调色 hover（更深一档）。 */
export const ACCENT_HOVER = tok('accentHover', '#C15F3C');
/** 强调色按下（再深一档；antd colorPrimaryActive / colorLinkActive）。 */
export const ACCENT_ACTIVE = tok('accentActive', '#A94F31');
/** 强调色浅底（选中/在岗节点的填充，替代旧 #ecfeff）。玻璃下换成半透明强调色。 */
export const ACCENT_SOFT_BG_RAW = tok('accentSoftBg', '#FBEEE7');
export const ACCENT_SOFT_BG = themeVar(THEME_VARS.ACCENT_SOFT_BG, ACCENT_SOFT_BG_RAW);

/**
 * 状态保留色（必须与图标+文字同时出现，不许只靠颜色）。两档界面风格取值一致；按配色的明暗取（palettes.ts 的 STATUS_LIGHT / STATUS_DARK）：
 * 浅色方案 = 原值（深一档压浅底）；暗色方案（cyber / nebula）亮一档压深底——标准档与玻璃档同值，玻璃档不再靠 palettes.css 按内联色值调亮。
 * - STATUS_*：字 / 图标；
 * - STATUS_*_FILL：实心点 / 进度条 / 时间轴标记（上面不压字；浅色方案与字同色，暗色方案用饱和一档）；
 * - STATUS_*_BG：浅底（暗色方案 = 同色相 12% 透明）。
 * 都是具体色值（字与实心是 #rrggbb，可以拼 `${X}33` 这类透明度）。
 */
const STATUS = PALETTE?.status ?? STATUS_LIGHT;
export const STATUS_OK = STATUS.ok;
export const STATUS_WARNING = STATUS.warning;
export const STATUS_CRITICAL = STATUS.critical;
export const STATUS_OK_FILL = STATUS.okFill;
export const STATUS_WARNING_FILL = STATUS.warningFill;
export const STATUS_CRITICAL_FILL = STATUS.criticalFill;
export const STATUS_OK_BG = STATUS.okBg;
export const STATUS_WARNING_BG = STATUS.warningBg;
export const STATUS_CRITICAL_BG = STATUS.criticalBg;
/** 压白字的实心徽标底（视频小窗「送入模型」角标）：两种明暗都用原值深红——白字 6.5:1，调亮后的红压不住白字。 */
export const STATUS_CRITICAL_BADGE = STATUS_LIGHT.critical;
/**
 * 组件里散落的状态色浅底 / 光圈（任务卡「运行中」点外圈、侧栏「未配置」提示框、任务详情的结论 / 失败胶囊……
 * 历史取值并不统一）：浅色方案逐字用调用方给的原值；暗色方案换成同语义的 STATUS_*_BG，免得深底上留一块浅色补丁、亮字压浅底看不清。
 */
export const statusTint = (tone: 'ok' | 'warning' | 'critical', raw: string): string => (PALETTE?.dark === true ? STATUS[`${tone}Bg`] : raw);

/** 页面/卡片底色（原值暖象牙白层级：Layout 底 < 卡片面）。 */
export const BG_LAYOUT_RAW = tok('bgLayout', '#F5F4EF');
export const BG_LAYOUT = themeVar(THEME_VARS.BG_LAYOUT, BG_LAYOUT_RAW);
export const BG_CONTAINER_RAW = tok('bgContainer', '#FAF9F5');
export const BG_CONTAINER = themeVar(THEME_VARS.BG_CONTAINER, BG_CONTAINER_RAW);
/** 深色侧栏底（只进 AntD Menu dark token）。 */
export const SIDER_BG = tok('siderBg', '#26251F');

/** 文字/辅助（文字永远用文字 token 色，不穿系列色）。
 * 对比度自检（陶土）：#29261B on #F5F4EF ≈ 12.9:1；#6B675C on #F5F4EF ≈ 5.1:1（≥4.5 达标）；其余方案见 palettes.json。 */
export const TEXT_PRIMARY_RAW = tok('textPrimary', '#29261B');
export const TEXT_PRIMARY = themeVar(THEME_VARS.TEXT_PRIMARY, TEXT_PRIMARY_RAW);
export const TEXT_SECONDARY_RAW = tok('textSecondary', '#6B675C');
export const TEXT_SECONDARY = themeVar(THEME_VARS.TEXT_SECONDARY, TEXT_SECONDARY_RAW);
export const BORDER_SUBTLE_RAW = tok('borderSubtle', '#E8E6DC');
export const BORDER_SUBTLE = themeVar(THEME_VARS.BORDER_SUBTLE, BORDER_SUBTLE_RAW);
export const SURFACE_SUBTLE_RAW = tok('surfaceSubtle', '#F0EEE6');
export const SURFACE_SUBTLE = themeVar(THEME_VARS.SURFACE_SUBTLE, SURFACE_SUBTLE_RAW);
/** 较强的中性描边（原值 #D9D5C8：侧栏分隔线、未选中勾选框、灰点）；具体色值，JS 拼接 / SVG 也能用。 */
export const LINE_STRONG = derived('lineStrong', '#D9D5C8');
/** 第三级文字（原值 #8B8674；antd colorTextTertiary）。 */
export const TEXT_TERTIARY = derived('textTertiary', '#8B8674');
/** 控件描边（原值 #DBD8CC；antd colorBorder）。 */
export const BORDER_CONTROL = derived('borderControl', '#DBD8CC');
/** 标准侧栏底（原值 #ECEAE1，比页面底深一档）。 */
export const SIDEBAR_BG_RAW = derived('sidebarBg', '#ECEAE1');
/** 白色面（弹出面板 / 小圆点底；原值纯白；暗色方案 = 抬亮的卡片底，不再是一块白）。 */
export const SURFACE_RAISED = derived('surfaceHi', '#fff');
/** 强调色底上的字（原值白；暗色方案的强调色很亮时换深色，白字对比度不够）。 */
export const ON_ACCENT = PALETTE?.dark === true && contrastWithWhite(rgbOf('accent', '217, 119, 87')) < 3 ? BG_LAYOUT_RAW : '#fff';
/** 深强调色字（原值 #8A4A2E：JSON 树键名这类）。 */
export const ACCENT_INK = derived('accentInk', '#8A4A2E');
/** 视频画面底（原值 #2A2822）。 */
export const VIDEO_WELL = derived('videoWell', '#2a2822');
/** 视频小窗外框（原值 #1D1C18）。 */
export const VIDEO_BG = derived('videoBg', '#1d1c18');
/** 强调色半透明（悬停 / 选中 / 搜索高亮）：rgba(强调色, alpha)。 */
export const accentRgba = (alpha: number): string => `rgba(${rgbOf('accent', '217, 119, 87')}, ${alpha})`;
/** 「黑色字」半透明（原值 rgba(0, 0, 0, alpha)；暗色方案换成主文字色，深底上看得见）。 */
export const inkRgba = (alpha: number): string => `rgba(${rgbOf('ink', '0, 0, 0')}, ${alpha})`;
/** 阴影色半透明（原值暖墨 rgba(41, 38, 27, alpha)；暗色方案为黑）。 */
export const shadowRgba = (alpha: number): string => `rgba(${rgbOf('shadow', '41, 38, 27')}, ${alpha})`;
/** 白字灰底小标签（原值次要文字色 rgba(107, 103, 92, alpha)；暗色方案次要文字是浅灰，白字看不清，改用强描边的深灰）。 */
export const neutralBadgeRgba = (alpha: number): string => `rgba(${PALETTE?.dark === true ? rgbOf('lineStrong', '217, 213, 200') : rgbOf('textSecondary', '107, 103, 92')}, ${alpha})`;

function contrastWithWhite(rgb: string): number {
  const [r = 0, g = 0, b = 0] = rgb.split(',').map((part) => {
    const x = Number(part.trim()) / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

/** 圆角（brief：常规 10-12，卡片 14）。 */
export const RADIUS_BASE = 10;
export const RADIUS_CARD = 14;

/** 数据/标注等宽字（utility 角色，主题切换不动）。 */
export const FONT_UTILITY = "'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace";
/**
 * 中文 display 字体：霞鹜文楷（只上页面大标题与 PageHeader，正文保持无衬线）。
 * 字体文件随包打包（main.tsx 引入 lxgw-wenkai-webfont 的常规 400 + 粗体 700），不依赖用户系统字体；后面的楷体只是加载完成前的兜底。
 */
export const FONT_DISPLAY = "'LXGW WenKai', 'Kaiti SC', 'STKaiti', 'KaiTi', serif";

/** 委派段类别色（身份色，Okabe-Ito 子集；顺序=链路顺序，全站唯一语义）。 */
export const SEGMENT_COLORS: Record<string, string> = {
  delegation_queue_ms: '#8a8a8a', // 排队（灰：等待语义）
  delegation_llm_ms: '#0072b2', // LLM 推理（蓝）
  delegation_tool_ms: '#e69f00', // 工具执行（橙）
  delegation_backfill_ms: '#56b4e9', // 回填（天蓝）
  delegation_speak_ms: '#cc79a7', // 开口（紫粉）
};

/**
 * unit 时间轴 lane 色块（色义全站唯一，UI 规范 §6.7）：
 * - speak 用唯一强调色（时间轴是工作台签名元素，风险预算花在这里）；
 * - tool_call/think 分别沿用委派段"工具执行/LLM 推理"的色相（同一语义同一色）；
 * - listen/muted 刻意安静（听与静音是常态，不该抢眼）。
 */
export const LANE_COLORS: Record<string, string> = {
  listen: '#b9cdd6', // 聆听（浅灰青：常态，安静）
  speak: ACCENT, // 说话（唯一强调色，随主题=陶土橙）
  tool_call: '#e69f00', // 工具调用（同"工具执行"橙）
  think: '#0072b2', // 思考（同"LLM 推理"蓝）
  muted: BORDER_SUBTLE_RAW, // 静音（中性浅灰 = 弱分隔色，随配色；原值 #E8E6DC：时钟仍在走）
};

export const LANE_LABELS: Record<string, string> = {
  listen: '聆听',
  speak: '说话',
  tool_call: '工具调用',
  think: '思考',
  muted: '静音',
};

/**
 * 五轨时间轴 · user_video 轨来源色（camera 青 / screen 紫；unknown=回灌帧
 * 只知有帧不知来源——media.summary 秒桶不保留 source 字段，降饱和示意）。
 * 刻意避开状态色与 lane 色相（青/紫不与陶土橙、think 蓝、工具橙撞车）。
 */
export const TRACK_VIDEO_COLORS: Record<string, string> = {
  camera: '#0e7490', // 摄像头（青）
  screen: '#6a51a3', // 屏幕共享（紫）
  screen_camera: '#3b4a9a', // 屏幕 + 摄像头（靛：青与紫之间）
  unknown: '#7fa8b8', // 回灌重建：有帧但来源未知（降饱和青灰）
};
export const TRACK_VIDEO_LABELS: Record<string, string> = {
  camera: '摄像头',
  screen: '屏幕共享',
  screen_camera: '屏幕 + 摄像头',
  unknown: '有画面（来源未知）',
};

/** 五轨时间轴 · user_audio 轨三档（有声/弱声/静音——同一青系明度阶，弱不抢眼）。 */
export const AUDIO_TIER_COLORS: Record<string, string> = {
  voiced: '#4e8d9c', // 有声
  soft: '#a8c6ce', // 弱声
  silent: derived('audioSilent', '#edece5'), // 静音（近底色，随配色；时钟仍在走）
};
export const AUDIO_TIER_LABELS: Record<string, string> = {
  voiced: '有声',
  soft: '弱声',
  silent: '静音',
};

export const SEGMENT_LABELS: Record<string, string> = {
  delegation_queue_ms: '排队',
  delegation_llm_ms: '模型推理',
  delegation_tool_ms: '工具执行',
  delegation_backfill_ms: '回填',
  delegation_speak_ms: '开口',
};
