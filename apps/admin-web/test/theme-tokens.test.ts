/**
 * token 变量化后标准界面取值不变（本文件在「没有 window.__CPM_PALETTE__」的单测环境里跑，常量取改造前的原值 = 陶土；
 * 各配色下的取值见 theme-palette-constants.test.ts）：
 * - 可换肤 token = `var(--cpm-xxx, <原值>)`，原值钉死为改造前的色值（标准界面不定义变量 → 取原值）；
 * - 强调色 / 语义色 / 时间轴与委派段类别色保持具体色值；
 * - AntD 标准主题（antdTheme）逐项等于改造前（tinycolor 派生只能吃原值，不能进 var()）；
 * - 源码审计：var() 进不了的场合（JS 拼接透明度、canvas、SVG 表现属性）不许用可换肤 token；
 * - glass.css 除两条与主题无关的全局规则外，全部挂在 [data-cpm-theme='glass'] / [data-cpm-refraction='on'] 下；
 * - 配色变量化：glass.css / index.css 里的陶土系与暖中性色都读 --cpm-pal-*，兜底 = 陶土方案派生出的同名变量值
 *   （陶土 + 两档逐像素不变的前提）；组件源码里不再有裸的陶土色字面量（待别人改的文件单列）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as tokens from '../src/theme/tokens';
import { antdGlassTheme, antdTheme } from '../src/theme/antdTheme';
import { derivePalette, getPalette } from '../src/theme/palettes';

/** 改造前的原值（与 git 历史 tokens.ts 一致；改色时两处同步）。 */
const ORIGINAL = {
  BG_LAYOUT: '#F5F4EF',
  BG_CONTAINER: '#FAF9F5',
  TEXT_PRIMARY: '#29261B',
  TEXT_SECONDARY: '#6B675C',
  BORDER_SUBTLE: '#E8E6DC',
  SURFACE_SUBTLE: '#F0EEE6',
  ACCENT_SOFT_BG: '#FBEEE7',
} as const;

describe('可换肤 token：var(--cpm-*, 原值)', () => {
  it.each(Object.entries(ORIGINAL))('%s', (name, raw) => {
    const key = name as keyof typeof ORIGINAL;
    const exported = tokens as unknown as Record<string, unknown>;
    expect(exported[`${key}_RAW`]).toBe(raw);
    expect(exported[key]).toBe(`var(${tokens.THEME_VARS[key]}, ${raw})`);
    expect(tokens.THEME_VARS[key]).toMatch(/^--cpm-[a-z-]+$/);
  });

  it('强调色 / 语义色 / 类别色保持具体色值', () => {
    expect(tokens.ACCENT).toBe('#D97757');
    expect(tokens.ACCENT_HOVER).toBe('#C15F3C');
    expect([tokens.STATUS_OK, tokens.STATUS_WARNING, tokens.STATUS_CRITICAL]).toEqual(['#15803d', '#b45309', '#b91c1c']);
    // 实心点 / 进度条在浅色方案（及没有方案对象时）与字同色；白字徽标底恒为原值深红
    expect([tokens.STATUS_OK_FILL, tokens.STATUS_WARNING_FILL, tokens.STATUS_CRITICAL_FILL]).toEqual(['#15803d', '#b45309', '#b91c1c']);
    expect([tokens.STATUS_OK_BG, tokens.STATUS_WARNING_BG, tokens.STATUS_CRITICAL_BG]).toEqual(['#f0fdf4', '#fffbeb', '#fef2f2']);
    expect(tokens.STATUS_CRITICAL_BADGE).toBe('#b91c1c');
    // 组件里散落的状态色浅底：没有方案对象（= 陶土）时逐字用调用方的原值
    expect(tokens.statusTint('warning', '#FDF4E3')).toBe('#FDF4E3');
    expect(tokens.SIDER_BG).toBe('#26251F');
    for (const palette of [tokens.LANE_COLORS, tokens.SEGMENT_COLORS, tokens.TRACK_VIDEO_COLORS, tokens.AUDIO_TIER_COLORS]) {
      for (const color of Object.values(palette)) expect(color).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(tokens.LANE_COLORS.speak).toBe(tokens.ACCENT);
  });
});

describe('AntD 主题', () => {
  it('标准主题逐项等于改造前（全是具体色值，没有 var()）', () => {
    expect(antdTheme.token).toMatchObject({
      colorPrimary: '#D97757',
      colorPrimaryHover: '#C15F3C',
      colorPrimaryActive: '#A94F31',
      colorLink: '#D97757',
      colorBgLayout: '#F5F4EF',
      colorBgContainer: '#FAF9F5',
      colorBgElevated: '#FAF9F5',
      colorText: '#29261B',
      colorTextSecondary: '#6B675C',
      colorTextTertiary: '#8B8674',
      colorBorder: '#DBD8CC',
      colorBorderSecondary: '#E8E6DC',
      colorSplit: '#E8E6DC',
      borderRadius: 10,
      borderRadiusSM: 8,
      borderRadiusLG: 14,
    });
    expect(antdTheme.components?.Layout).toMatchObject({ siderBg: '#26251F', headerBg: '#FAF9F5', bodyBg: '#F5F4EF' });
    expect(antdTheme.components?.Table).toMatchObject({ headerBg: '#F0EEE6', headerColor: '#29261B' });
    expect(JSON.stringify(antdTheme)).not.toContain('var(');
  });

  it('玻璃主题同样不含 var()（AntD 派生色只认具体色值），强调色不变', () => {
    expect(JSON.stringify(antdGlassTheme)).not.toContain('var(');
    expect(antdGlassTheme.token?.colorPrimary).toBe(tokens.ACCENT);
    expect(antdGlassTheme.token?.fontFamily).toBe(antdTheme.token?.fontFamily);
  });
});

// ─── 源码审计 ───────────────────────────────────────────────────────────────

const SRC = path.resolve(__dirname, '../src');
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}
const THEMED = [...Object.keys(ORIGINAL), 'SIDEBAR_BG', 'SIDEBAR_LINE'];
const themed = `(?:${THEMED.join('|')})`;

describe('源码审计：var() 进不了的场合不许用可换肤 token', () => {
  const files = sourceFiles(SRC).filter((file) => !file.endsWith(path.join('theme', 'tokens.ts')));
  const offenders = (pattern: RegExp): string[] =>
    files.flatMap((file) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map((line, index) => (pattern.test(line) ? `${path.relative(SRC, file)}:${index + 1}: ${line.trim()}` : null))
        .filter((hit): hit is string => hit !== null),
    );

  it('没有 `${TOKEN}80` 式的透明度拼接', () => {
    expect(offenders(new RegExp(`\\$\\{${themed}\\}[0-9a-fA-F]{2}\\b`))).toEqual([]);
  });

  it('SVG 表现属性（fill= / stroke= / stopColor=）不直接吃可换肤 token', () => {
    expect(offenders(new RegExp(`\\b(fill|stroke|stopColor|floodColor|lightingColor)=\\{[^}]*\\b${themed}\\b(?!_RAW)`))).toEqual([]);
  });

  it('canvas 2D 上下文不吃可换肤 token', () => {
    expect(offenders(new RegExp(`\\b(fillStyle|strokeStyle|shadowColor)\\s*=\\s*[^;]*\\b${themed}\\b(?!_RAW)`))).toEqual([]);
  });

  it('antdTheme 只用 *_RAW', () => {
    const text = fs
      .readFileSync(path.join(SRC, 'theme', 'antdTheme.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(text).not.toMatch(new RegExp(`\\b${themed}\\b(?!_RAW)`));
  });
});

describe('glass.css 作用域', () => {
  const css = fs.readFileSync(path.join(SRC, 'theme', 'glass.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // 顶层选择器（剥掉 @media 包裹后逐条规则取选择器）
  const selectors = [...css.replace(/@media[^{]+\{([\s\S]*?\})\s*\}/g, '$1').matchAll(/([^{}]+)\{[^{}]*\}/g)].map((match) => match[1]!.trim());

  it('每条规则都限定在玻璃 / 折射属性下（标准界面零匹配）；例外只有与主题无关的两条', () => {
    const allowedGlobal = ['.cpm-titlebar-drag', 'html .ant-drawer-right > .ant-drawer-content-wrapper,\nhtml .ant-drawer-left > .ant-drawer-content-wrapper'];
    const unscoped = selectors.filter((selector) =>
      selector
        .split(',')
        .map((part) => part.trim())
        .some((part) => !/^(html)?\[data-cpm-(theme|refraction)=/.test(part) && !/^\[data-cpm-(theme|refraction)=/.test(part)),
    );
    expect(unscoped.map((selector) => selector.replace(/\s+/g, ' '))).toEqual(allowedGlobal.map((selector) => selector.replace(/\s+/g, ' ')));
  });

  it('-webkit-backdrop-filter 前缀声明里不用 CSS 变量（WebKit 不解析）', () => {
    expect(css).not.toMatch(/-webkit-backdrop-filter:[^;]*var\(/);
  });

  it('可换肤变量在玻璃主题下都有定义', () => {
    for (const name of Object.values(tokens.THEME_VARS)) expect(css).toContain(`${name}:`);
  });

  it('不按文案 / 内联样式认元素，不留演示台属性（界面是六语的；与 glass-a2-scope 对 glass-a2.css 的约束同口径）', () => {
    expect(css).not.toMatch(/\[(aria-label|title|alt|placeholder)[\^$*|~]?=/);
    expect(css).not.toMatch(/\[style[\^$*|~]?=/);
    expect(css).not.toMatch(/data-demo-|--demo-/);
  });

  it('用到的 .cpm-* 类名钩子在组件源码里都有（不留只剩样式、没人渲染的旧规则）', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [path.join(dir, entry.name)] : []));
    const source = walk(SRC)
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');
    const hooks = [...new Set([...css.matchAll(/\.(cpm-[a-z0-9-]+)/g)].map((match) => match[1]!))];
    expect(hooks.length).toBeGreaterThan(10);
    expect(hooks.filter((hook) => !source.includes(hook))).toEqual([]);
  });
});

describe('界面字体（index.css）', () => {
  it('body 的 font-family 与 antd token fontFamily 同一条栈（普通 div / span 不落到 WebKit 缺省的 -webkit-standard 宋体）', () => {
    const css = fs.readFileSync(path.join(SRC, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const match = /(?:^|\n)body\s*\{[^}]*?font-family:\s*([^;]+);/.exec(css);
    expect(match, 'index.css 里要有 body { font-family: … }').not.toBeNull();
    const stack = (value: string): string[] => value.split(',').map((part) => part.trim().replace(/^['"]|['"]$/g, ''));
    expect(stack(match![1]!)).toEqual(stack(String(antdTheme.token?.fontFamily)));
    // 标题字体（文楷）只在元素上单独写，不进全局
    expect(stack(match![1]!).filter((family) => family === 'serif' || /WenKai|Kaiti|KaiTi|Songti|STSong|SimSun|Georgia/i.test(family))).toEqual([]);
  });

  it('标题字体霞鹜文楷随包打包：FONT_DISPLAY 首选它，main.tsx 引入常规 + 粗体，字体文件全走包内相对路径', () => {
    expect(tokens.FONT_DISPLAY.split(',')[0]!.trim()).toBe("'LXGW WenKai'");
    const main = fs.readFileSync(path.join(SRC, 'main.tsx'), 'utf8');
    for (const weight of ['regular', 'bold']) {
      expect(main).toContain(`import 'lxgw-wenkai-webfont/lxgwwenkai-${weight}.css';`);
      const css = fs.readFileSync(path.resolve(__dirname, `../node_modules/lxgw-wenkai-webfont/lxgwwenkai-${weight}.css`), 'utf8');
      const urls = [...css.matchAll(/url\(['"]?([^'")]+)/g)].map((m) => m[1]!);
      expect(urls.length).toBeGreaterThan(50);
      expect(urls.filter((url) => !url.startsWith('./files/'))).toEqual([]);
    }
  });
});

// ─── 配色变量化审计 ─────────────────────────────────────────────────────────

/** 陶土方案的派生变量（首帧在陶土下写的就是这些值）。 */
const TERRACOTTA_VARS = derivePalette(getPalette('terracotta')).vars;
/** 陶土系 / 暖中性色的 RGB（出现在样式里就必须包在 var(--cpm-pal-*, …) 的兜底里）。 */
const PALETTE_FAMILY = new Set([
  '217,119,87', '193,95,60', '169,79,49', '251,238,231', '228,136,104', '215,114,82', '214,118,86', '192,92,60', '255,206,178',
  '244,204,186', '253,246,242', '120,40,15', '120,42,16', '138,74,46', '245,244,239', '250,249,245', '38,37,31', '41,38,27',
  '107,103,92', '232,230,220', '240,238,230', '94,90,79', '119,114,95', '255,253,248', '251,250,246', '139,134,116', '219,216,204',
  '236,234,225', '217,213,200', '230,227,216', '237,236,229', '38,36,30', '239,235,226', '252,251,247', '233,196,142', '126,160,142',
  '144,181,207', '253,236,205', '255,243,214', '254,232,232', '233,248,238', '255,248,230', '240,246,251', '29,28,23', '31,30,25',
  '29,28,24', '42,40,34',
]);
const normalize = (value: string): string => value.replace(/\s+/g, '').toLowerCase();

/** `var(--cpm-pal-<名>, <兜底>)`（兜底按括号配平取）。 */
function palVars(text: string): Array<{ name: string; fallback: string }> {
  const out: Array<{ name: string; fallback: string }> = [];
  const re = /var\(--cpm-pal-([a-z0-9-]+)\s*,/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let depth = 1;
    let i = re.lastIndex;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
    }
    out.push({ name: `--cpm-pal-${m[1]}`, fallback: text.slice(re.lastIndex, i - 1).trim() });
  }
  return out;
}

/** 去掉所有 var(--cpm-pal-*, …) 之后还剩下的陶土系色值（rgb 三元组 / 十六进制）。 */
function barePaletteColors(text: string): string[] {
  let stripped = text;
  for (;;) {
    const next = stripped.replace(/var\(--cpm-pal-[a-z0-9-]+\s*,[^()]*(?:\([^()]*\))*[^()]*\)/g, 'PAL');
    if (next === stripped) break;
    stripped = next;
  }
  const hits: string[] = [];
  for (const m of stripped.matchAll(/rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/g)) {
    const key = `${m[1]},${m[2]},${m[3]}`;
    if (PALETTE_FAMILY.has(key)) hits.push(m[0]);
  }
  for (const m of stripped.matchAll(/#([0-9a-f]{6})\b/gi)) {
    const n = parseInt(m[1]!, 16);
    if (PALETTE_FAMILY.has(`${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`)) hits.push(m[0]);
  }
  return hits;
}

describe('配色变量化（glass.css / index.css）', () => {
  const files = ['theme/glass.css', 'index.css'].map((rel) => ({ rel, css: fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '') }));

  it.each(files.map((f) => [f.rel, f] as const))('%s：陶土系 / 暖中性色都包在 var(--cpm-pal-*, 原值) 里（白色描边 / 内高光按规则留白）', (_rel, { css }) => {
    expect(barePaletteColors(css)).toEqual([]);
  });

  it.each(files.map((f) => [f.rel, f] as const))('%s：兜底 = 陶土方案同名变量的值（陶土下逐字等价）；只用派生表里有的变量名或按需挂钩', (_rel, { css }) => {
    const hooks = /^--cpm-pal-(glass-base|panel-rgb|tint-[a-z-]+-rgb|ambient-[1-4]-rgb)$/;
    const uses = palVars(css);
    expect(uses.length).toBeGreaterThan(0);
    for (const { name, fallback } of uses) {
      if (fallback.startsWith('var(')) continue; // 嵌套兜底（环境光第一团 → 强调色）：内层单独校验
      const expected = TERRACOTTA_VARS[name];
      if (expected === undefined) {
        expect(name, `${name} 既不在陶土派生表里，也不是按需挂钩`).toMatch(hooks);
        continue;
      }
      expect(normalize(fallback), name).toBe(normalize(expected));
    }
  });
});

describe('组件源码：不用 antd 预置 volcano', () => {
  it('volcano 的字色与陶土强调色几乎同色（暗色算法下 ΔE2000 ≈ 4.8），非陶土配色下像漏了陶土：Tag / Badge 等一律不用', () => {
    const offenders = sourceFiles(SRC).flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      return /['"`]volcano['"`]/.test(text) ? [path.relative(SRC, file)] : [];
    });
    expect(offenders).toEqual([]);
  });
});

describe('组件源码：不再有裸的陶土色字面量', () => {
  /** 方案数据 / 原值兜底本身，以及待别人改的文件（经协调方转交：StartPage 归 P2）。 */
  const EXEMPT = new Set([path.join('theme', 'palettes.ts'), path.join('theme', 'tokens.ts'), path.join('theme', 'antdTheme.ts')]);
  const files = sourceFiles(SRC).filter((file) => !EXEMPT.has(path.relative(SRC, file)) && !file.includes(`${path.sep}i18n${path.sep}`));

  it('ts / tsx 里的陶土系色值都在 var(--cpm-pal-*, …) 兜底里', () => {
    const offenders = files.flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      return barePaletteColors(text).map((hit) => `${path.relative(SRC, file)}: ${hit}`);
    });
    expect(offenders).toEqual([]);
  });
});
