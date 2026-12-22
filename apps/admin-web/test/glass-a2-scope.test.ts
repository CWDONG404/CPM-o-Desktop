/**
 * 液态玻璃 A2 / 配色两份样式表的作用域与写法审计（theme/glass-a2.css、theme/palettes.css；glass.css 的同类审计在 theme-tokens.test.ts）：
 * - 每条规则（含 @supports / @media 里的）的每个选择器都以 html[data-cpm-theme='glass'] 开头——标准界面一条都不匹配；
 *   例外：@property 注册、@keyframes，以及 palettes.css 里只写 --cpm-pal-ambient-* 变量的方案块（设置页的迷你预览在标准档也读）；
 * - 演示台的子选项属性 / 变量（data-demo-*、--demo-*）一个都不许留（注释里也不许）；
 * - 不按文案认元素（aria-label / title / alt / placeholder 属性选择器）；glass-a2.css 不按内联样式认元素，palettes.css 只许按
 *   语义色常量（color / background 的 rgb 值）认；
 * - -webkit-backdrop-filter 不吃 var()（WebKit 不解析）；原生分支保留且通透定稿（只用 -clear 材质）；保留「减少动态效果」；
 * - 样式表里用到的 .cpm-* 类名钩子在组件源码里都有（钩子不悬空）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.join(__dirname, '..', 'src');
const read = (name: string): string => fs.readFileSync(path.join(SRC, 'theme', name), 'utf8');
const FILES = { 'glass-a2.css': read('glass-a2.css'), 'palettes.css': read('palettes.css') } as const;
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
/** 每份样式表最后一节的标题前缀（截断守卫用；新增末节时随改）。 */
const LAST_SECTION = { 'glass-a2.css': '/* ─── 14. ', 'palettes.css': '/* ─── H. ' } as const;

interface Rule {
  selector: string;
  body: string;
  /** 外层 at-rule 链（如 ['@supports (...)']）。 */
  within: string[];
}

/** 逐条取规则：@supports / @media 递归展开，@property / @keyframes 整块记为 at 规则（不算选择器）。 */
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
      const inner = rules(body, [...within, prelude]);
      out.push(...inner.rules);
      atBlocks.push(...inner.atBlocks);
    } else if (prelude.startsWith('@')) atBlocks.push(prelude);
    else out.push({ selector: prelude, body, within });
    i = j + 1;
  }
  return { rules: out, atBlocks };
}

/** 顶层逗号切选择器列表（括号里的逗号不切：:is(a, b)）。 */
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

const AMBIENT_BLOCK = /^html\[data-cpm-palette='[a-z]+'\]$/;
const onlyAmbientVars = (body: string): boolean =>
  body
    .split(';')
    .map((decl) => decl.trim())
    .filter((decl) => decl !== '')
    .every((decl) => /^--cpm-pal-ambient-[1-4]-rgb\s*:/.test(decl));

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(tsx?)$/.test(entry.name) ? [full] : [];
  });
}

describe.each(Object.entries(FILES))('%s', (name, raw) => {
  const css = stripComments(raw);
  const parsed = rules(css);

  it('规则不少（整份都在，没有被截断）', () => {
    // 截断守卫看两件事：最后一节的标题还在、且标题后面仍有规则（文件尾没被吃掉）；条数下限留出余量——
    // 删掉一条确已作废的规则（如 2026-12-01 撤掉侧栏 Logo 方块的渐变底）不该把这条测红，大段丢失才该红。
    expect(parsed.rules.length).toBeGreaterThan(name === 'glass-a2.css' ? 150 : 100);
    const marker = LAST_SECTION[name as keyof typeof LAST_SECTION];
    const at = raw.lastIndexOf(marker);
    expect(at, `${name} 缺最后一节「${marker.trim()}」`).toBeGreaterThan(-1);
    expect(rules(stripComments(raw.slice(at))).rules.length).toBeGreaterThan(0);
  });

  it("每个选择器都限定在 html[data-cpm-theme='glass'] 下（例外：配色方案块里的环境光变量）", () => {
    const unscoped: string[] = [];
    for (const rule of parsed.rules) {
      if (name === 'palettes.css' && AMBIENT_BLOCK.test(rule.selector) && onlyAmbientVars(rule.body)) continue;
      for (const part of splitSelectors(rule.selector)) {
        if (!part.startsWith("html[data-cpm-theme='glass']")) unscoped.push(part.replace(/\s+/g, ' ').slice(0, 140));
      }
    }
    expect(unscoped).toEqual([]);
  });

  it('at 规则只有 @property / @keyframes（其余都是 @supports / @media 包着的规则）', () => {
    for (const prelude of parsed.atBlocks) expect(prelude).toMatch(/^@(property|keyframes)\s/);
  });

  it('不留演示台的子选项属性与变量（注释里也不留）', () => {
    expect(raw).not.toMatch(/data-demo-/);
    expect(raw).not.toMatch(/--demo-/);
  });

  it('不按文案认元素（界面是六语的）', () => {
    expect(css).not.toMatch(/\[(aria-label|title|alt|placeholder)[\^$*|~]?=/);
  });

  it('按内联样式认元素：glass-a2.css 一条都没有；palettes.css 只按语义色常量认', () => {
    const styleSelectors = [...css.matchAll(/\[style[\^$*|~]?=\s*'([^']*)'\]/g)].map((match) => match[1]!);
    if (name === 'glass-a2.css') expect(styleSelectors).toEqual([]);
    else for (const value of styleSelectors) expect(value).toMatch(/^(; )?(color|background): rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)$/);
  });

  it('-webkit-backdrop-filter 不吃 var()（WebKit 不解析前缀声明里的变量）', () => {
    expect(css).not.toMatch(/-webkit-backdrop-filter:[^;]*var\(/);
  });
});

describe('palettes.css：暗色方案的状态色交给 tokens', () => {
  it('不再按内联色值调暗色方案的状态色（STATUS_* 按明暗取值，暗色方案本身就是亮一档，标准档与玻璃档同值）', () => {
    const originals = ['21, 128, 61', '180, 83, 9', '185, 28, 28', '240, 253, 244', '255, 251, 235', '254, 242, 242'];
    const offenders = rules(stripComments(FILES['palettes.css']))
      .rules.flatMap((rule) => splitSelectors(rule.selector))
      // 只看匹配暗色方案的选择器（:not([data-cpm-dark]) 是浅色方案玻璃档的加深一档，照旧按内联色值认）
      .filter((part) => part.replaceAll(':not([data-cpm-dark])', '').includes('[data-cpm-dark]') && originals.some((rgb) => part.includes(`rgb(${rgb})`)));
    expect(offenders).toEqual([]);
  });
});

describe('glass-a2.css 定稿组合', () => {
  const css = stripComments(FILES['glass-a2.css']);
  const parsed = rules(css);

  it('保留 Mac App 原生分支（@supports -apple-visual-effect），材质只用通透档（-clear）', () => {
    const native = parsed.rules.filter((rule) => rule.within.some((at) => at.includes('-apple-visual-effect')));
    expect(native.length).toBeGreaterThan(20);
    // 声明里的取值（@supports 条件里的那个不算：前面是左括号）
    const materials = [...css.matchAll(/(?<!\()-apple-visual-effect:\s*([^;!(){}]+)[;!]/g)].map((match) => match[1]!.trim());
    expect(materials.length).toBeGreaterThan(0);
    for (const value of materials) expect(value).toBe('-apple-system-glass-material-clear');
  });

  it('保留「减少动态效果」', () => {
    expect(parsed.rules.some((rule) => rule.within.some((at) => at.includes('prefers-reduced-motion')))).toBe(true);
  });

  it('着色主按钮 = 描边（outline）：没有实心着色体；胶囊 = 光环（halo）', () => {
    expect(css).toContain('--a2b-outline-line');
    expect(css).not.toMatch(/--a2g-tint-body|--a2b-solid|--a2b-soft\b/);
    expect(css).toContain('.cpm-mic-glow');
    expect(css).toContain('.cpm-mic-capsule');
  });
});

describe('类名钩子不悬空', () => {
  const source = walk(SRC)
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
  const hooks = new Set<string>();
  for (const raw of Object.values(FILES)) for (const match of stripComments(raw).matchAll(/\.(cpm-[a-z0-9-]+)/g)) hooks.add(match[1]!);

  it.each([...hooks].sort())('.%s 在组件源码里有', (hook) => {
    expect(source).toContain(hook);
  });
});
