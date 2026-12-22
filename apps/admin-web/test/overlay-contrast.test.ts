/**
 * 浮层可读性（2026-10-04 用户反馈：暗色方案下悬停气泡近黑底配深色字，底部按钮、unit 时间格的 Tooltip 都看不清）。
 *
 * 根因：AntD 的 Tooltip 拿 colorTextLightSolid 当字色（tooltipColor），而暗色方案为了亮强调色上的主按钮，把全局
 *   colorTextLightSolid 设成了深色页面底（antdTheme.ts 的 LIGHT_SOLID_TEXT）；气泡底又是近黑的烟色 / 比页面还暗的 --pal-tooltip，
 *   字 / 底只有 1.03:1。修法：Tooltip 在组件级把字色钉回主文字、底色换抬亮的 surfaceHi；下拉 / 选择框下拉 / 气泡卡片 / 全局提示 / 通知
 *   在暗色方案用派生的浮层底 elevated（标准档走 antd 组件 token，玻璃档走 palettes.css 的 --pal-overlay）。
 *
 * 这里按 AntD 的合并规则（@ant-design/cssinjs-utils 的 getDefaultComponentToken / getComponentToken：组件级覆盖的别名 token
 * 先于全局 token，组件 token 的缺省值也按覆盖后的值算）算出 9 套配色 × 两档风格下浮层实际的字色 / 底色，玻璃档的底色按样式表取
 * （陶土 = glass.css，其余方案 = palettes.css A 段的 --pal-*，var(--cpm-pal-*) 用该方案的派生值代入），断言：
 * - 正文对比度 ≥ 4.5:1：底色按 alpha 叠在页面底、卡片底、纯白、纯黑上都成立——Mac App 原生材质下页面透明，透明度拉满时背后可能是亮壁纸；
 * - 玻璃档透明度 0 / 100：浮层底的 alpha 按 transparency.css 的公式换算后照样成立；Tooltip 不受透明度影响（transparency.css 不碰它）；
 * - 暗色方案：浮层与页面、卡片可区分（亮度对比：浮层 ≥ 1.2 / 1.15——透明度 100 时玻璃浮层最透，深空约 1.24 / 1.19；Tooltip ≥ 1.4 / 1.35）。
 *   修之前：暗色方案 Tooltip 字 / 底 1.03:1、底与页面 1.03:1；下拉等浮层与页面 1.04–1.08:1。
 * - 样式表里没有别的规则改 Tooltip 字色（否则上面按 token 算的字色不作数）；palettes.css 里派生变量的兜底 = 该方案的派生值。
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { theme, type ThemeConfig } from 'antd';
import { PALETTE_IDS, derivePalette, getPalette, parseColor, type PaletteId } from '../src/theme/palettes';

const SRC = path.join(__dirname, '..', 'src');
const readCss = (name: string): string => fs.readFileSync(path.join(SRC, 'theme', name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const GLASS_CSS = readCss('glass.css');
const PALETTES_CSS = readCss('palettes.css');
const GLASS_A2_CSS = readCss('glass-a2.css');
const TRANSPARENCY_CSS = readCss('transparency.css');
const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

// ─── 颜色 ────────────────────────────────────────────────────────────────────
type Rgba = { r: number; g: number; b: number; a: number };
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };
function color(value: string): Rgba {
  const parsed = parseColor(value);
  if (parsed === null) throw new Error(`不是颜色：${value}`);
  return parsed;
}
/** 半透明色叠在不透明底上。 */
const over = (top: Rgba, bottom: Rgba): Rgba => ({
  r: top.r * top.a + bottom.r * (1 - top.a),
  g: top.g * top.a + bottom.g * (1 - top.a),
  b: top.b * top.a + bottom.b * (1 - top.a),
  a: 1,
});
const luminance = (c: Rgba): number => {
  const lin = (v: number): number => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
};
/** WCAG 2.x 对比度（两色都要不透明）。 */
const contrast = (a: Rgba, b: Rgba): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

// ─── 样式表 ──────────────────────────────────────────────────────────────────
interface Rule {
  selectors: string[];
  decls: Record<string, string>;
}
function parseRules(css: string): Rule[] {
  const out: Rule[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const prelude = css.slice(i, open).trim();
    let depth = 0;
    let j = open;
    for (; j < css.length; j += 1) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}' && --depth === 0) break;
    }
    const body = css.slice(open + 1, j);
    if (/^@(supports|media)\b/.test(prelude)) out.push(...parseRules(body));
    else if (!prelude.startsWith('@')) out.push({ selectors: splitTop(prelude, ',').map(squash), decls: declarations(body) });
    i = j + 1;
  }
  return out;
}
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}
function declarations(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of splitTop(body, ';')) {
    const at = part.indexOf(':');
    if (at > 0) out[part.slice(0, at).trim()] = squash(part.slice(at + 1));
  }
  return out;
}
/** 选择器列表里正好有这一条的规则的某个声明（找不到就抛错——规则被改名 / 删掉时测试要跟着看）。 */
function declOf(css: string, selector: string, prop: string): string {
  const hits = parseRules(css).filter((rule) => rule.selectors.includes(selector) && rule.decls[prop] !== undefined);
  if (hits.length !== 1) throw new Error(`${selector} { ${prop} } 应正好一条，实际 ${hits.length} 条`);
  return hits[0]!.decls[prop]!;
}
/** palettes.css A 段：某方案的 --pal-* 声明。 */
function paletteBlock(id: PaletteId): Record<string, string> {
  const rule = parseRules(PALETTES_CSS).find((r) => r.selectors.length === 1 && r.selectors[0] === `html[data-cpm-theme='glass'][data-cpm-palette='${id}']`);
  if (rule === undefined) throw new Error(`palettes.css 没有 ${id} 的 A 段`);
  return rule.decls;
}
/** var(--cpm-pal-*, 兜底) 用该方案的派生值代入（派生表里没有时用兜底）。 */
function resolvePalVars(value: string, id: PaletteId): string {
  const vars = derivePalette(getPalette(id)).vars;
  return value.replace(/var\(\s*(--cpm-pal-[a-z0-9-]+)\s*(?:,\s*([^()]*))?\)/g, (_m, name: string, fallback?: string) => vars[name] ?? fallback ?? '');
}

// ─── 主题（每个方案重新载入 antdTheme.ts） ───────────────────────────────────
async function loadThemes(id: PaletteId): Promise<{ standard: ThemeConfig; glass: ThemeConfig }> {
  vi.resetModules();
  (globalThis as { __CPM_PALETTE__?: unknown }).__CPM_PALETTE__ = { id };
  const mod = await import('../src/theme/antdTheme');
  return { standard: mod.antdTheme, glass: mod.antdGlassTheme };
}
afterEach(() => {
  delete (globalThis as { __CPM_PALETTE__?: unknown }).__CPM_PALETTE__;
  vi.resetModules();
});

type Popup = 'Dropdown' | 'Select' | 'Popover' | 'Message' | 'Notification';
const POPUPS: readonly Popup[] = ['Dropdown', 'Select', 'Popover', 'Message', 'Notification'];
/** AntD 合并规则：组件级覆盖 > 全局 token（getDesignToken 已含算法与全局覆盖）。 */
function effective(config: ThemeConfig, component: 'Tooltip' | Popup, key: 'colorTextLightSolid' | 'colorBgSpotlight' | 'colorBgElevated' | 'colorText'): string {
  const own = (config.components?.[component] as Record<string, unknown> | undefined)?.[key];
  if (typeof own === 'string') return own;
  const global = theme.getDesignToken(config) as unknown as Record<string, unknown>;
  return String(global[key]);
}

/** 玻璃档透明度对浮层底 alpha 的换算（transparency.css 第 1 节的 --cpm-gt-fill-pop；t = 透明度 / 100）。 */
function popAlpha(alpha: number, t: number, dark: boolean): number {
  const o = Math.max(0, 0.5 - t) * 2;
  const c = Math.max(0, t - 0.5) * 2;
  const k = 1 + 0.3 * o - 0.35 * c;
  const floor = dark ? 0.78 : 0.62;
  return Math.min(Math.max(alpha * k, Math.min(alpha, floor)), Math.max(alpha, 0.96));
}

interface Case {
  id: PaletteId;
  dark: boolean;
  page: Rgba;
  card: Rgba;
  /** 浮层名 → { 字, 底（可半透明）}。 */
  tooltip: { text: Rgba; bg: Rgba };
  popups: Record<Popup, { text: Rgba; bg: Rgba }>;
}
async function cases(style: 'standard' | 'glass'): Promise<Case[]> {
  const out: Case[] = [];
  for (const id of PALETTE_IDS) {
    const palette = getPalette(id);
    const themes = await loadThemes(id);
    const config = themes[style];
    const page = color(palette.tokens.bgLayout);
    const card = color(palette.tokens.bgContainer);
    const tooltipText = color(effective(config, 'Tooltip', 'colorTextLightSolid'));
    let tooltipBg: Rgba;
    let popupBg: (popup: Popup) => Rgba;
    if (style === 'standard') {
      tooltipBg = color(effective(config, 'Tooltip', 'colorBgSpotlight'));
      popupBg = (popup) => color(effective(config, popup, 'colorBgElevated'));
    } else if (id === 'terracotta') {
      // 陶土：palettes.css 一条都不匹配，底色在 glass.css（第 10 节）
      tooltipBg = color(resolvePalVars(declOf(GLASS_CSS, "[data-cpm-theme='glass'] .ant-tooltip .ant-tooltip-inner", 'background-color'), id));
      const fill = color(resolvePalVars(declOf(GLASS_CSS, "[data-cpm-theme='glass'] .ant-dropdown .ant-dropdown-menu", 'background-color'), id));
      popupBg = () => fill;
    } else {
      const block = paletteBlock(id);
      tooltipBg = color(resolvePalVars(block['--pal-tooltip']!, id));
      const overlay = color(resolvePalVars(block['--pal-overlay']!, id));
      popupBg = () => overlay;
    }
    const popups = Object.fromEntries(POPUPS.map((popup) => [popup, { text: color(effective(config, popup, 'colorText')), bg: popupBg(popup) }])) as Case['popups'];
    out.push({ id, dark: palette.dark, page, card, tooltip: { text: tooltipText, bg: tooltipBg }, popups });
  }
  return out;
}

/** 叠在这些底上都要读得清：页面底、卡片底，以及原生材质下页面透明时最坏的纯白 / 纯黑。 */
const backdrops = (c: Case): Rgba[] => [c.page, c.card, WHITE, BLACK];
const minContrast = (text: Rgba, bg: Rgba, c: Case): number => Math.min(...backdrops(c).map((under) => contrast(text, over(bg, under))));

describe('浮层可读性：AntD 合并规则与样式表前提', () => {
  it('AntD 的 Tooltip 仍然拿 colorTextLightSolid 当字色、colorBgSpotlight 当底色（升级 antd 时这条红了要重看本文件的算法）', () => {
    const style = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'antd', 'es', 'tooltip', 'style', 'index.js'), 'utf8');
    expect(style).toMatch(/tooltipColor:\s*colorTextLightSolid/);
    expect(style).toMatch(/tooltipBg:\s*colorBgSpotlight/);
  });

  it('样式表里没有规则改 Tooltip 字色；透明度样式表不碰 Tooltip；暗色方案的 Tooltip / 浮层底只由 C5 那条读 --pal-* 的规则画', () => {
    for (const css of [GLASS_CSS, GLASS_A2_CSS, PALETTES_CSS, TRANSPARENCY_CSS]) {
      for (const rule of parseRules(css)) {
        if (rule.selectors.some((sel) => sel.includes('.ant-tooltip'))) expect(rule.decls.color, rule.selectors.join(', ')).toBeUndefined();
      }
    }
    expect(TRANSPARENCY_CSS).not.toContain('.ant-tooltip');
    const tooltipBgRules = parseRules(PALETTES_CSS).filter((rule) => rule.selectors.some((sel) => sel.endsWith('.ant-tooltip .ant-tooltip-inner')) && (rule.decls['background-color'] ?? rule.decls.background) !== undefined);
    expect(tooltipBgRules.map((rule) => rule.decls['background-color'])).toEqual(['var(--pal-tooltip)']);
    // 透明度换算的常量（popAlpha 照抄的就是这几项）
    expect(TRANSPARENCY_CSS).toContain('--cpm-gt-k: calc(1 + 0.3 * var(--cpm-gt-o) - 0.35 * var(--cpm-gt-c))');
    expect(TRANSPARENCY_CSS).toContain('--cpm-gt-fill-pop: clamp(min(alpha, var(--cpm-gt-floor-pop)), calc(alpha * var(--cpm-gt-k)), max(alpha, 0.96))');
    expect(TRANSPARENCY_CSS).toMatch(/--cpm-gt-floor-pop: 0\.62;[\s\S]*\[data-cpm-dark\] \{[\s\S]*--cpm-gt-floor-pop: 0\.78;/);
  });

  it('palettes.css 里 var(--cpm-pal-*, 兜底) 的兜底 = 该方案的派生值（首帧变量还没到时也是同一个颜色）', () => {
    for (const id of PALETTE_IDS) {
      if (id === 'terracotta') continue;
      const vars = derivePalette(getPalette(id)).vars;
      for (const [prop, value] of Object.entries(paletteBlock(id))) {
        for (const m of value.matchAll(/var\(\s*(--cpm-pal-[a-z0-9-]+)\s*,\s*([^()]*)\)/g)) {
          expect(vars[m[1]!], `${id} ${prop} 读的 ${m[1]} 派生表里要有`).toBeDefined();
          expect(squash(m[2]!), `${id} ${prop}`).toBe(vars[m[1]!]);
        }
      }
    }
  });
});

describe.each(['standard', 'glass'] as const)('浮层可读性：%s', (style) => {
  it('Tooltip：9 套配色字 / 底 ≥ 4.5:1（叠在页面 / 卡片 / 纯白 / 纯黑上都算）；暗色方案比页面、卡片亮得出来', async () => {
    const report: string[] = [];
    for (const c of await cases(style)) {
      const ratio = minContrast(c.tooltip.text, c.tooltip.bg, c);
      report.push(`${c.id} ${ratio.toFixed(2)}`);
      expect(ratio, `${style} / ${c.id} Tooltip 正文`).toBeGreaterThanOrEqual(4.5);
      if (c.dark) {
        expect(contrast(over(c.tooltip.bg, c.page), c.page), `${style} / ${c.id} Tooltip 与页面`).toBeGreaterThanOrEqual(1.4);
        expect(contrast(over(c.tooltip.bg, c.card), c.card), `${style} / ${c.id} Tooltip 与卡片`).toBeGreaterThanOrEqual(1.35);
      }
    }
    expect(report).toHaveLength(PALETTE_IDS.length);
  });

  it('下拉 / 选择框下拉 / 气泡卡片 / 全局提示 / 通知：正文 ≥ 4.5:1；暗色方案的浮层与页面、卡片可区分', async () => {
    for (const c of await cases(style)) {
      for (const popup of POPUPS) {
        const { text, bg } = c.popups[popup];
        const alphas = style === 'glass' ? [0, 0.5, 1].map((t) => popAlpha(bg.a, t, c.dark)) : [bg.a];
        for (const a of alphas) {
          const layer = { ...bg, a };
          expect(minContrast(text, layer, c), `${style} / ${c.id} ${popup} 正文（alpha ${a.toFixed(2)}）`).toBeGreaterThanOrEqual(4.5);
          if (c.dark) {
            expect(contrast(over(layer, c.page), c.page), `${style} / ${c.id} ${popup} 与页面（alpha ${a.toFixed(2)}）`).toBeGreaterThanOrEqual(1.2);
            expect(contrast(over(layer, c.card), c.card), `${style} / ${c.id} ${popup} 与卡片（alpha ${a.toFixed(2)}）`).toBeGreaterThanOrEqual(1.15);
          }
        }
      }
    }
  });
});

describe('浮层可读性：浅色方案不回归', () => {
  it('浅色方案的两套主题不带任何暗色浮层覆盖（Tooltip 仍是烟色底 + AntD 缺省白字）', async () => {
    for (const id of PALETTE_IDS.filter((p) => !getPalette(p).dark)) {
      const { standard, glass } = await loadThemes(id);
      expect(Object.keys(standard.components ?? {}), id).toEqual(['Layout', 'Menu', 'Table']);
      expect(glass.components?.Tooltip, id).toEqual({ colorBgSpotlight: glass.token?.colorBgSpotlight });
      expect(theme.getDesignToken(standard).colorTextLightSolid, id).toBe('#fff');
    }
  });

  it('暗色方案：玻璃档 antd 的 Tooltip 底与 palettes.css 的 --pal-tooltip 同色同 alpha', async () => {
    for (const id of PALETTE_IDS.filter((p) => getPalette(p).dark)) {
      const { glass } = await loadThemes(id);
      expect(color(String(glass.components?.Tooltip?.colorBgSpotlight)), id).toEqual(color(resolvePalVars(paletteBlock(id)['--pal-tooltip']!, id)));
    }
  });
});
