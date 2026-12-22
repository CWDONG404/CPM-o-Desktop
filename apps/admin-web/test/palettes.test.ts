/**
 * 配色方案（theme/palettes.ts）：
 * - 方案 id / 暗色清单 / 缺省值与 @cpmo/core appearance 插件逐项一致（admin-web 不依赖 @cpmo/core，读它的源码比对）；
 * - derivePalette：陶土逐字得改造前的原值（「陶土 + 标准档」逐像素不变的前提）；其余方案的派生规则与演示台 boot.js 同口径；
 * - 缓存 / 样式文本与首帧脚本同口径（名字只收 --cpm-pal-*，挡掉能跳出声明的字符）；activePalette 只认 id、按本表重新派生。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DARK_PALETTE_IDS,
  DEFAULT_PALETTE_ID,
  ORIGINAL_PALETTE_ID,
  PALETTES,
  PALETTE_IDS,
  PALETTE_TOKEN_KEYS,
  STATUS_DARK,
  STATUS_LIGHT,
  activePalette,
  derivePalette,
  getPalette,
  isDarkPalette,
  isPaletteId,
  paletteStyleText,
  parseCachedPalette,
  parseColor,
  rgbToHex,
  serializePalette,
  toCachedPalette,
} from '../src/theme/palettes';

const CORE_APPEARANCE = path.resolve(__dirname, '../../../packages/core/src/plugins/appearance/index.ts');

/** 从 core 源码里取 `export const NAME = [...]` / `= '...'`（只读文本，不执行 core）。 */
function coreList(name: string): string[] {
  const text = fs.readFileSync(CORE_APPEARANCE, 'utf8');
  const m = new RegExp(`export const ${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(text);
  if (!m) throw new Error(`core 源码里找不到 ${name}`);
  return [...m[1]!.matchAll(/'([^']+)'/g)].map((hit) => hit[1]!);
}
function coreScalar(name: string): string {
  const m = new RegExp(`export const ${name}(?::[^=]+)?\\s*=\\s*'([^']+)'`).exec(fs.readFileSync(CORE_APPEARANCE, 'utf8'));
  if (!m) throw new Error(`core 源码里找不到 ${name}`);
  return m[1]!;
}

describe('方案 id 与 @cpmo/core 一致', () => {
  it('APPEARANCE_PALETTE_IDS（含顺序）/ DARK_PALETTE_IDS / 缺省配色', () => {
    expect([...PALETTE_IDS]).toEqual(coreList('APPEARANCE_PALETTE_IDS'));
    expect([...DARK_PALETTE_IDS]).toEqual(coreList('DARK_PALETTE_IDS'));
    expect(DEFAULT_PALETTE_ID).toBe(coreScalar('DEFAULT_APPEARANCE_PALETTE'));
  });

  it('PALETTES 顺序 = PALETTE_IDS；dark 标记 = DARK_PALETTE_IDS', () => {
    expect(PALETTES.map((p) => p.id)).toEqual([...PALETTE_IDS]);
    expect(PALETTES.filter((p) => p.dark).map((p) => p.id)).toEqual([...DARK_PALETTE_IDS]);
    for (const p of PALETTES) expect(isDarkPalette(p.id)).toBe(p.dark);
    expect(DEFAULT_PALETTE_ID).toBe('ocean');
    expect(ORIGINAL_PALETTE_ID).toBe('terracotta');
  });

  it('getPalette：未知 id → 缺省方案；isPaletteId / isDarkPalette 容错', () => {
    expect(getPalette('cyber').id).toBe('cyber');
    expect(getPalette('neon').id).toBe(DEFAULT_PALETTE_ID);
    expect(getPalette(undefined).id).toBe(DEFAULT_PALETTE_ID);
    expect(isPaletteId('nebula')).toBe(true);
    expect(isPaletteId('Nebula')).toBe(false);
    expect(isPaletteId(3)).toBe(false);
    expect(isDarkPalette('neon')).toBe(false);
    expect(isDarkPalette(undefined)).toBe(false);
  });
});

describe('方案数据', () => {
  it.each(PALETTES.map((p) => [p.id, p] as const))('%s：17 个 token 都是具体色值；色块 / 渐变形状正确', (_id, p) => {
    expect(Object.keys(p.tokens).sort()).toEqual([...PALETTE_TOKEN_KEYS].sort());
    for (const key of PALETTE_TOKEN_KEYS) expect(parseColor(p.tokens[key]), `${p.id}.${key}`).not.toBeNull();
    expect(p.swatches.length).toBeGreaterThan(0);
    for (const swatch of p.swatches) expect(swatch).toMatch(/^#[0-9A-F]{6}$/i);
    if (p.accentGradient !== null) expect(p.accentGradient).toMatch(/^linear-gradient\(/);
    expect(p.name).not.toBe('');
  });

  it('陶土 = 改造前的产品色（tokens.ts / antdTheme.ts 的原值）', () => {
    expect(getPalette('terracotta').tokens).toMatchObject({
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
    });
  });
});

describe('parseColor / rgbToHex', () => {
  it('认 #RGB / #RRGGBB / #RRGGBBAA / rgb() / rgba()，其余 null', () => {
    expect(parseColor('#abc')).toEqual({ r: 170, g: 187, b: 204, a: 1 });
    expect(parseColor('#D97757')).toEqual({ r: 217, g: 119, b: 87, a: 1 });
    expect(parseColor('#00000080')?.a).toBeCloseTo(128 / 255);
    expect(parseColor('rgba(41, 38, 27, 0.13)')).toEqual({ r: 41, g: 38, b: 27, a: 0.13 });
    expect(parseColor('rgb(1 2 3 / 50%)')).toEqual({ r: 1, g: 2, b: 3, a: 0.5 });
    for (const bad of ['var(--x)', 'red', '#12345', 'rgba(300, 0, 0, 1)', 'rgba(1, 2, 3, 2)', undefined, 7]) expect(parseColor(bad)).toBeNull();
  });

  it('rgbToHex：大写、两位补零、越界截断', () => {
    expect(rgbToHex('236, 234, 225')).toBe('#ECEAE1');
    expect(rgbToHex('0, 9, 255')).toBe('#0009FF');
    expect(rgbToHex('300, -4, 12.6')).toBe('#FF000D');
  });
});

// ─── 派生 ────────────────────────────────────────────────────────────────────

/** 17 个 token 的 --cpm-pal-<kebab> 与 -rgb，外加与演示台同名的派生色（每个方案都有）。 */
const ALWAYS = [
  ...PALETTE_TOKEN_KEYS.flatMap((key) => {
    const name = key.replace(/([a-z])([A-Z0-9])/g, '$1-$2').toLowerCase();
    return [`--cpm-pal-${name}`, `--cpm-pal-${name}-rgb`];
  }),
  ...['accent-light', 'accent-mid', 'accent-rim', 'accent-dark', 'accent-glow', 'accent-deep', 'accent-ember', 'accent-ink', 'accent-tint', 'accent-pale', 'shadow', 'surface-hi'].map((name) => `--cpm-pal-${name}-rgb`),
  '--cpm-pal-accent-gradient',
  '--cpm-pal-color-scheme',
  ...['text-tertiary', 'border-control', 'sidebar-bg', 'line-strong', 'surface-strong', 'audio-silent', 'sider-trigger', 'sider-sub', 'video-bg', 'video-well'].map((name) => `--cpm-pal-${name}`),
  '--cpm-pal-smoke-rgb',
  '--cpm-pal-ink-rgb',
];
const TINT_VARS = ['side-warn', 'warning', 'error', 'success', 'auth', 'ask'].map((name) => `--cpm-pal-tint-${name}-rgb`);

describe('derivePalette', () => {
  it('陶土：派生色 / 中性挂钩逐字等于改造前散落在源码里的原值；按需挂钩一个不写', () => {
    const d = derivePalette(getPalette('terracotta'));
    expect(d.vars).toMatchObject({
      '--cpm-pal-accent': '#D97757',
      '--cpm-pal-accent-rgb': '217, 119, 87',
      '--cpm-pal-accent-hover-rgb': '193, 95, 60',
      '--cpm-pal-accent-active-rgb': '169, 79, 49',
      '--cpm-pal-text-primary-rgb': '41, 38, 27',
      '--cpm-pal-glass-fill-rgb': '255, 253, 248',
      '--cpm-pal-accent-light-rgb': '228, 136, 104',
      '--cpm-pal-accent-mid-rgb': '215, 114, 82',
      '--cpm-pal-accent-rim-rgb': '214, 118, 86',
      '--cpm-pal-accent-dark-rgb': '192, 92, 60',
      '--cpm-pal-accent-glow-rgb': '255, 206, 178',
      '--cpm-pal-accent-deep-rgb': '120, 40, 15',
      '--cpm-pal-accent-ember-rgb': '120, 42, 16',
      '--cpm-pal-accent-ink-rgb': '138, 74, 46',
      '--cpm-pal-accent-tint-rgb': '244, 204, 186',
      '--cpm-pal-accent-pale-rgb': '253, 246, 242',
      '--cpm-pal-shadow-rgb': '41, 38, 27',
      '--cpm-pal-surface-hi-rgb': '255, 255, 255',
      '--cpm-pal-accent-gradient': '#D97757',
      '--cpm-pal-color-scheme': 'light',
      '--cpm-pal-text-tertiary': '#8B8674',
      '--cpm-pal-border-control': '#DBD8CC',
      '--cpm-pal-sidebar-bg': '#ECEAE1',
      '--cpm-pal-line-strong': '#D9D5C8',
      '--cpm-pal-surface-strong': '#E6E3D8',
      '--cpm-pal-audio-silent': '#EDECE5',
      '--cpm-pal-sider-trigger': '#1D1C17',
      '--cpm-pal-sider-sub': '#1F1E19',
      '--cpm-pal-video-bg': '#1D1C18',
      '--cpm-pal-video-well': '#2A2822',
      '--cpm-pal-smoke-rgb': '38, 36, 30',
      '--cpm-pal-ink-rgb': '0, 0, 0',
    });
    expect(Object.keys(d.vars).sort()).toEqual([...ALWAYS].sort());
    expect(d.rgb.siderInk).toBe('250, 249, 245');
    expect(d).toMatchObject({ id: 'terracotta', dark: false, accentGradient: null });
  });

  it('浅色方案（ocean）：强调色变体按色相差换算、按需挂钩（页面底 / 卡片底变了）写上、状态浅底不写', () => {
    const d = derivePalette(getPalette('ocean'));
    expect(d.vars['--cpm-pal-accent-rgb']).toBe('9, 102, 207');
    expect(d.vars['--cpm-pal-accent-light-rgb']).not.toBe('228, 136, 104');
    expect(d.vars['--cpm-pal-shadow-rgb']).toBe('22, 32, 48');
    expect(d.vars['--cpm-pal-surface-hi-rgb']).toBe('255, 255, 255');
    expect(d.vars['--cpm-pal-glass-base']).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
    expect(d.vars['--cpm-pal-panel-rgb']).toBe('248, 250, 253');
    for (const name of TINT_VARS) expect(d.vars[name]).toBeUndefined();
    expect(d.vars['--cpm-pal-elevated-rgb']).toBeUndefined();
    expect(d.vars['--cpm-pal-sidebar-bg']).not.toBe('#ECEAE1');
    expect(d.vars['--cpm-pal-ink-rgb']).toBe('0, 0, 0');
    expect(d.vars['--cpm-pal-color-scheme']).toBe('light');
  });

  it('暗色方案（cyber）：阴影黑、白色面换成抬亮的卡片底、状态浅底换深底、「黑色字」换主文字、color-scheme dark', () => {
    const d = derivePalette(getPalette('cyber'));
    expect(d.dark).toBe(true);
    expect(d.vars['--cpm-pal-shadow-rgb']).toBe('0, 0, 0');
    expect(d.vars['--cpm-pal-surface-hi-rgb']).not.toBe('255, 255, 255');
    for (const name of TINT_VARS) expect(d.vars[name]).toMatch(/^\d+, \d+, \d+$/);
    // 浮层底：卡片底（13, 22, 40）往主文字（228, 238, 255）抬 10%；Tooltip 用的白色面再亮一档（16%）
    expect(d.vars['--cpm-pal-elevated-rgb']).toBe('35, 44, 62');
    expect(d.vars['--cpm-pal-surface-hi-rgb']).toBe('47, 57, 74');
    expect(d.vars['--cpm-pal-ink-rgb']).toBe(d.vars['--cpm-pal-text-primary-rgb']);
    expect(d.vars['--cpm-pal-color-scheme']).toBe('dark');
    expect(d.rgb.siderInk).toBe(d.rgb.textPrimary);
    expect(d.vars['--cpm-pal-accent-gradient']).toMatch(/^linear-gradient\(/);
    expect(d.accentGradient).toMatch(/^linear-gradient\(/);
  });

  it.each(PALETTES.map((p) => [p.id, p] as const))('%s：变量名只用 --cpm-pal-*，值不含能跳出声明的字符；必有的变量都在', (_id, p) => {
    const d = derivePalette(p);
    for (const [name, value] of Object.entries(d.vars)) {
      expect(name).toMatch(/^--cpm-pal-[a-z0-9-]+$/);
      expect(value).not.toMatch(/[;{}<>\\]/);
      expect(value.trim()).toBe(value);
    }
    for (const name of ALWAYS) expect(d.vars[name], name).toBeDefined();
    for (const name of Object.keys(d.vars).filter((key) => /-rgb$/.test(key))) expect(d.vars[name]).toMatch(/^\d{1,3}, \d{1,3}, \d{1,3}$/);
  });

  it.each(PALETTES.map((p) => [p.id, p] as const))('%s：状态保留色按明暗取（浅色 = 改造前原值，暗色亮一档）', (_id, p) => {
    expect(derivePalette(p).status).toBe(p.dark ? STATUS_DARK : STATUS_LIGHT);
  });

  it('状态保留色两套：浅色 = 改造前原值、实心与字同色；暗色字 400 档 / 实心 500 档 / 浅底 = 实心色 12%', () => {
    expect(STATUS_LIGHT).toEqual({ ok: '#15803d', warning: '#b45309', critical: '#b91c1c', okFill: '#15803d', warningFill: '#b45309', criticalFill: '#b91c1c', okBg: '#f0fdf4', warningBg: '#fffbeb', criticalBg: '#fef2f2' });
    expect(STATUS_DARK).toMatchObject({ ok: '#4ade80', warning: '#fbbf24', critical: '#f87171', okFill: '#22c55e', warningFill: '#f59e0b', criticalFill: '#ef4444' });
    for (const tone of ['ok', 'warning', 'critical'] as const) {
      const fill = parseColor(STATUS_DARK[`${tone}Fill`])!;
      expect(STATUS_DARK[`${tone}Bg`]).toBe(`rgba(${fill.r}, ${fill.g}, ${fill.b}, 0.12)`);
    }
  });

  it('按方案记忆化（同一对象）', () => {
    expect(derivePalette(getPalette('mint'))).toBe(derivePalette(getPalette('mint')));
  });
});

describe('缓存 / 样式文本 / 当前方案', () => {
  it('serialize → parse 往返；不带 rgb（JS 按 id 重新派生）', () => {
    const d = derivePalette(getPalette('nebula'));
    const parsed = parseCachedPalette(serializePalette(d));
    expect(parsed).toEqual(toCachedPalette(d));
    expect(parsed).not.toHaveProperty('rgb');
    expect(parsed).not.toHaveProperty('status'); // 状态色只给 JS 常量用，不进首帧缓存（首帧快照不变）
    expect(parsed).toMatchObject({ v: 1, id: 'nebula', dark: true });
  });

  it('parseCachedPalette 丢弃脏值', () => {
    expect(parseCachedPalette(null)).toBeNull();
    expect(parseCachedPalette('')).toBeNull();
    expect(parseCachedPalette('{bad')).toBeNull();
    expect(parseCachedPalette('null')).toBeNull();
    expect(parseCachedPalette(JSON.stringify({ v: 2, id: 'ocean', vars: {} }))).toBeNull();
    expect(parseCachedPalette(JSON.stringify({ v: 1, id: 'Ocean;', vars: {} }))).toBeNull();
    expect(parseCachedPalette(JSON.stringify({ v: 1, id: 'ocean' }))).toBeNull();
  });

  it('paletteStyleText：零优先级 :root，只收 --cpm-pal-* 且挡掉 ; { } < > \\，暗色加 color-scheme', () => {
    const text = paletteStyleText({ dark: true, vars: { '--cpm-pal-accent': '#123456', '--other': 'x', '--cpm-pal-evil': 'red;} body{display:none', '--cpm-pal-x': '<b>' } });
    expect(text).toBe(':where(:root){--cpm-pal-accent:#123456;color-scheme:dark;}');
    expect(paletteStyleText({ dark: false, vars: {} })).toBe(':where(:root){}');
  });

  it('activePalette：只认方案对象里的 id，按本表重新派生（缓存里的色值不信）；没有 / 不认识 → null', () => {
    expect(activePalette(undefined)).toBeNull();
    expect(activePalette(null)).toBeNull();
    expect(activePalette({ id: 'neon' })).toBeNull();
    const forged = { ...toCachedPalette(derivePalette(getPalette('rose'))), tokens: { accent: '#000000' } };
    expect(activePalette(forged)?.tokens.accent).toBe(getPalette('rose').tokens.accent);
    expect(activePalette({ id: 'rose' })).toBe(derivePalette(getPalette('rose')));
  });

  it('测试环境（没有 window.__CPM_PALETTE__）：activePalette() = null', () => {
    expect(activePalette()).toBeNull();
  });
});
