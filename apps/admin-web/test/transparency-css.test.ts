/**
 * 透明度样式表（theme/transparency.css）的写法审计：
 * - 作用域：每个选择器都限定在玻璃档，并且都要求 <html data-cpm-transparency>（默认值 50 不写这个属性 → 默认档一条都不匹配，
 *   与改版前逐像素一致是结构上保证的）；at 规则只有相对颜色语法的 @supports；
 * - f(t) 的不动点 = 0.5 = DEFAULT_TRANSPARENCY / 100；雾只在原生材质下调；玻璃底整段包在 @supports 里；
 * - 覆盖关系不漂移：每条覆盖规则去掉插进去的 :where([data-cpm-transparency]…) 后，就是 glass.css / glass-a2.css / palettes.css 里
 *   某条规则的原选择器（优先级相同、靠排在后面取胜），相对颜色语法里的 <原色> 就是那条规则里的原值；
 * - 我的气泡：多彩方案（--pal-bubble-user 是渐变）才排除，其余方案都是颜色；
 * - 不加 backdrop-filter / 动画；类名钩子在组件源码里都有；GlassLayer 把它排在 palettes.css 之后。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TRANSPARENCY, TRANSPARENCY_ATTR, TRANSPARENCY_VAR } from '../src/theme/appearance';

const SRC = path.join(__dirname, '..', 'src');
const read = (name: string): string => fs.readFileSync(path.join(SRC, 'theme', name), 'utf8');
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

interface Rule {
  selector: string;
  body: string;
  within: string[];
}

function rules(css: string, within: string[] = []): { rules: Rule[]; atBlocks: string[] } {
  const out: Rule[] = [];
  const atBlocks: string[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const prelude = css.slice(i, open).trim();
    let depth = 0;
    let j = open;
    for (; j < css.length; j += 1) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const body = css.slice(open + 1, j);
    if (/^@(supports|media)\b/.test(prelude)) {
      atBlocks.push(prelude);
      const inner = rules(body, [...within, prelude]);
      out.push(...inner.rules);
    } else if (prelude.startsWith('@')) atBlocks.push(prelude);
    else out.push({ selector: squash(prelude), body, within });
    i = j + 1;
  }
  return { rules: out, atBlocks };
}

function splitSelectors(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of selector) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim() !== '') parts.push(cur.trim());
  return parts;
}

/** 去掉插进去的 :where([data-cpm-transparency]…)（括号配平），得到被覆盖规则的原选择器。 */
function baseSelector(selector: string): string {
  const start = selector.indexOf(':where([data-cpm-transparency]');
  if (start < 0) return selector;
  let depth = 0;
  let j = start + ':where'.length;
  for (; j < selector.length; j += 1) {
    if (selector[j] === '(') depth += 1;
    else if (selector[j] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return squash(selector.slice(0, start) + selector.slice(j + 1));
}

/** 声明 → { 属性: 值 }（去 !important 标记前的空白；值里的括号不切）。 */
function declarations(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  let depth = 0;
  let cur = '';
  const flush = () => {
    const at = cur.indexOf(':');
    if (at > 0) out[cur.slice(0, at).trim()] = squash(cur.slice(at + 1));
    cur = '';
  };
  for (const ch of body) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ';' && depth === 0) flush();
    else cur += ch;
  }
  flush();
  return out;
}

const RAW = read('transparency.css');
const CSS = stripComments(RAW);
const PARSED = rules(CSS);
const RCS_GUARD = '@supports (color: rgb(from red r g b / clamp(0, calc(alpha * 0.5), 1)))';
const BASES = (['glass.css', 'glass-a2.css', 'palettes.css'] as const).map((name) => ({ name, rules: rules(stripComments(read(name))).rules }));

/** 原选择器在三层里对应的规则（同一选择器可能出现在多条规则里：全部返回）。 */
function baseRules(selector: string): Array<{ file: string; rule: Rule }> {
  const found: Array<{ file: string; rule: Rule }> = [];
  for (const { name, rules: list } of BASES) {
    for (const rule of list) if (rule.within.length === 0 && splitSelectors(rule.selector).map(squash).includes(selector)) found.push({ file: name, rule });
  }
  return found;
}

describe('transparency.css 作用域', () => {
  it('规则都在（没被截断），at 规则只有相对颜色语法的 @supports', () => {
    expect(PARSED.rules.length).toBeGreaterThanOrEqual(25);
    expect(PARSED.atBlocks).toEqual([RCS_GUARD]);
  });

  it(`每个选择器都限定在玻璃档，且都要求 [${TRANSPARENCY_ATTR}]（默认值不写这个属性 → 默认档一条都不匹配）`, () => {
    const bad: string[] = [];
    for (const rule of PARSED.rules) {
      for (const part of splitSelectors(rule.selector)) {
        const scoped = part.startsWith("html[data-cpm-theme='glass']") || part.startsWith("[data-cpm-theme='glass']");
        if (!scoped || !part.includes(`[${TRANSPARENCY_ATTR}]`)) bad.push(part.slice(0, 160));
      }
    }
    expect(bad).toEqual([]);
  });

  it('不动点：t 缺省 0.5 = DEFAULT_TRANSPARENCY / 100，o / c 都以 0.5 为界；JS 写的变量名对得上', () => {
    expect(DEFAULT_TRANSPARENCY / 100).toBe(0.5);
    expect(CSS).toContain(`--cpm-gt: var(${TRANSPARENCY_VAR}, 0.5);`);
    expect(CSS).toContain('--cpm-gt-o: calc(max(0, 0.5 - var(--cpm-gt)) * 2);');
    expect(CSS).toContain('--cpm-gt-c: calc(max(0, var(--cpm-gt) - 0.5) * 2);');
  });

  it('窗口雾只在原生材质下调（浏览器 / 没有原生材质时页面背后没有桌面），而且不依赖相对颜色语法', () => {
    const haze = PARSED.rules.filter((rule) => rule.selector.includes('body::after'));
    expect(haze).toHaveLength(1);
    expect(haze[0]!.within).toEqual([]);
    for (const part of splitSelectors(haze[0]!.selector)) expect(part).toContain("[data-cpm-material='native']");
    expect(declarations(haze[0]!.body)).toEqual({
      opacity: 'var(--cpm-gt-haze-keep)',
      'background-image': expect.stringContaining('var(--cpm-gt-haze-solid)'),
    });
  });

  it('玻璃底整段在 @supports 里、只换 alpha（rgb(from <原色> r g b / 配方)）；带字的面有下限，暗色方案另算', () => {
    const fills = PARSED.rules.filter((rule) => rule.within.includes(RCS_GUARD));
    expect(fills.length).toBeGreaterThanOrEqual(20);
    for (const rule of fills) {
      for (const [prop, value] of Object.entries(declarations(rule.body))) {
        expect(['background', 'background-color', '--cpm-bg-container'], rule.selector).toContain(prop);
        expect(value, rule.selector).toMatch(/^rgb\(from .+ r g b \/ var\(--cpm-gt-fill(-pop)?\)\)( !important)?$/);
      }
    }
    expect(CSS).toMatch(/--cpm-gt-fill: clamp\(min\(alpha, var\(--cpm-gt-floor\)\), calc\(alpha \* var\(--cpm-gt-k\)\), max\(alpha, 0\.94\)\);/);
    const dark = PARSED.rules.find((rule) => rule.selector === "html[data-cpm-theme='glass'][data-cpm-transparency][data-cpm-dark]");
    expect(declarations(dark!.body)).toEqual({ '--cpm-gt-haze-min': '0.4', '--cpm-gt-floor': '0.5', '--cpm-gt-floor-pop': '0.78' });
    // 雾：t = 1 时浅色留 15%、暗色留 40%（暗底浅字压在亮壁纸上掉得快）
    expect(CSS).toContain('--cpm-gt-haze-min: 0.15;');
    expect(CSS).toContain('--cpm-gt-haze-keep: calc(1 - var(--cpm-gt-c) * (1 - var(--cpm-gt-haze-min)));');
  });

  it('不加 backdrop-filter、不加动画 / 过渡', () => {
    expect(CSS).not.toMatch(/backdrop-filter|animation|transition|@keyframes/);
  });
});

describe('覆盖关系不漂移（对照 glass.css / glass-a2.css / palettes.css）', () => {
  // 唯一没有样式表原规则的：陶土的 antd 卡片底在 antdGlassTheme（Card colorBgContainer = rgba(glassFill, 0.5)）
  const NO_BASE = new Set(["[data-cpm-theme='glass'] .ant-card"]);
  const overrides = PARSED.rules.filter((rule) => rule.selector.includes(':where([data-cpm-transparency]'));

  it('每条覆盖规则的原选择器都在三层里（优先级相同、靠排在后面取胜）', () => {
    expect(overrides.length).toBeGreaterThanOrEqual(22);
    const missing: string[] = [];
    for (const rule of overrides) {
      for (const part of splitSelectors(rule.selector)) {
        const base = baseSelector(part);
        if (!NO_BASE.has(base) && baseRules(base).length === 0) missing.push(base);
      }
    }
    expect(missing).toEqual([]);
  });

  it('<原色> = 原规则里同一属性的原值（改了三层里的底色要一起改这里）', () => {
    const drift: string[] = [];
    for (const rule of overrides) {
      const decls = declarations(rule.body);
      for (const [prop, value] of Object.entries(decls)) {
        const origin = /^rgb\(from (.+) r g b \//.exec(value)?.[1];
        if (origin === undefined) continue;
        for (const part of splitSelectors(rule.selector)) {
          const base = baseSelector(part);
          if (NO_BASE.has(base)) continue;
          const values = baseRules(base).flatMap(({ rule: baseRule }) => {
            const own = declarations(baseRule.body);
            return [own[prop], prop === 'background-color' ? own.background : prop === 'background' ? own['background-color'] : undefined].filter((v): v is string => v !== undefined);
          });
          if (!values.some((v) => v.replace(/ !important$/, '') === origin)) drift.push(`${base} { ${prop}: ${origin} } ← 原规则是 ${values.join(' | ') || '（没有这个属性）'}`);
        }
      }
    }
    expect(drift).toEqual([]);
  });

  it('窗口雾覆盖的两条原规则（陶土 = glass-a2.css 第 2 节，其余方案 = palettes.css B 段）还在，并且原雾都是 background 单色', () => {
    const haze = PARSED.rules.find((rule) => rule.selector.includes('body::after'))!;
    const sources = splitSelectors(haze.selector).map((part) => baseRules(baseSelector(part)));
    expect(sources.map((list) => list.map((entry) => entry.file))).toEqual([['glass-a2.css'], ['palettes.css']]);
    expect(declarations(sources[0]![0]!.rule.body).background).toMatch(/^rgba\(246, 244, 239, 0\.46\)$/);
    expect(declarations(sources[1]![0]!.rule.body).background).toBe('var(--pal-fog)');
  });

  it('我的气泡：被排除的正好是 --pal-bubble-user 为渐变的方案，其余方案都是颜色（相对颜色语法接得住）', () => {
    const palettes = stripComments(read('palettes.css'));
    const values = [...palettes.matchAll(/html\[data-cpm-theme='glass'\]\[data-cpm-palette='([a-z]+)'\]\s*\{([\s\S]*?)\n\}/g)].map((match) => ({ id: match[1]!, value: declarations(match[2]!)['--pal-bubble-user'] }));
    expect(values.length).toBe(8);
    const gradients = values.filter((entry) => /gradient\(/.test(entry.value ?? '')).map((entry) => entry.id).sort();
    for (const entry of values) if (!gradients.includes(entry.id)) expect(entry.value, entry.id).toMatch(/^rgba\(\d+, \d+, \d+, [\d.]+\)$/);
    const rule = overrides.find((item) => item.selector.includes('.cpm-bubble-user') && item.selector.includes(':not([data-cpm-palette='));
    const excluded = [...(rule?.selector.matchAll(/\[data-cpm-palette='([a-z]+)'\]/g) ?? [])].map((match) => match[1]!).filter((id) => id !== 'terracotta').sort();
    expect(excluded).toEqual(gradients);
  });
});

describe('接线', () => {
  it('GlassLayer 按 index → glass → glass-a2 → palettes → transparency 的顺序 import', () => {
    const layer = fs.readFileSync(path.join(SRC, 'theme', 'GlassLayer.tsx'), 'utf8');
    const order = ["'../index.css'", "'./glass.css'", "'./glass-a2.css'", "'./palettes.css'", "'./transparency.css'"].map((spec) => layer.indexOf(`import ${spec};`));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('样式表里用到的 .cpm-* 类名钩子在组件源码里都有', () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return /\.tsx?$/.test(entry.name) ? [full] : [];
      });
    const source = walk(SRC)
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');
    const hooks = [...new Set([...CSS.matchAll(/\.(cpm-[a-z0-9-]+)/g)].map((match) => match[1]!))];
    expect(hooks.length).toBeGreaterThan(8);
    for (const hook of hooks) expect(source, hook).toContain(hook);
  });
});
