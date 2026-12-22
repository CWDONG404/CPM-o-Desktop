/**
 * 外观状态合并（theme/appearance.ts）：配置 / 设置页乐观值 / 壳状态 / 系统减少透明度 / 首帧缓存的组合，
 * 配置与页面不一致时的重载判定（planConfigReload），以及 index.html 首帧内联脚本与 resolveAppearance 同口径
 * （同一组输入写出同样的 <html> 属性）；透明度的口径（与 core 一致的取值范围 / 默认值、规范化、首帧缓存、来源优先级、写到 <html> 的属性与变量）
 * 以及 index.html 第三段首帧脚本与 applyTransparencyToElement 同口径。运行时（installAppearance / setTheme / setPalette / setTransparency）
 * 见 appearance-runtime.test.ts。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_CACHE_KEY,
  DEFAULT_TRANSPARENCY,
  TRANSPARENCY_ATTR,
  TRANSPARENCY_CACHE_KEY,
  TRANSPARENCY_MAX,
  TRANSPARENCY_MIN,
  TRANSPARENCY_VAR,
  TRANSPARENCY_WRITE_DEBOUNCE_MS,
  applyAppearanceToElement,
  applyTransparencyToElement,
  normalizeTransparency,
  parseCachedTransparency,
  serializeTransparency,
  isChromiumEngine,
  parseAppearanceConfig,
  parseCachedAppearance,
  parseReloadGuard,
  parseShellAppearance,
  planConfigReload,
  resolveAppearance,
  RELOAD_GUARD_MS,
  toCachedAppearance,
  type AppearanceInputs,
  type CachedAppearance,
  type ShellAppearance,
} from '../src/theme/appearance';

const base: AppearanceInputs = { shell: null, shellPending: false, cached: null, systemReducedTransparency: false, chromium: false };
const shell = (patch: Partial<ShellAppearance> = {}): ShellAppearance => ({ theme: 'glass', material: 'liquid-glass', titlebarInset: 32, reduceTransparency: false, appearance: null, nativeGlass: false, ...patch });
const cache = (patch: Partial<CachedAppearance> = {}): CachedAppearance => ({ v: 1, preference: 'glass', theme: 'glass', material: 'css', refraction: false, titlebarInset: 0, ...patch });

describe('resolveAppearance 偏好来源', () => {
  it('什么都没有：液态玻璃（缺省，与 @cpmo/core DEFAULT_APPEARANCE_THEME 一致）、缺省配色 ocean', () => {
    const r = resolveAppearance(base);
    expect(r).toMatchObject({ preference: 'glass', preferenceSource: 'default', theme: 'glass', material: 'css', refraction: false, titlebarInset: 0, nativeMaterial: null, nativeGlass: false, palette: 'ocean', dark: false });
  });

  it('配置 glass → 玻璃；enabled=false 一律标准', () => {
    expect(resolveAppearance({ ...base, config: { theme: 'glass', enabled: true } })).toMatchObject({ preference: 'glass', preferenceSource: 'config', theme: 'glass', material: 'css' });
    expect(resolveAppearance({ ...base, config: { theme: 'glass', enabled: false } })).toMatchObject({ preference: 'standard', theme: 'standard' });
  });

  it('优先级：乐观值 > 配置 > 壳所知 > 缓存', () => {
    const all: AppearanceInputs = { ...base, pending: 'standard', config: { theme: 'glass', enabled: true }, shell: shell({ theme: 'glass' }), cached: cache() };
    expect(resolveAppearance(all).preferenceSource).toBe('pending');
    expect(resolveAppearance({ ...all, pending: undefined }).preferenceSource).toBe('config');
    expect(resolveAppearance({ ...all, pending: undefined, config: undefined }).preferenceSource).toBe('shell');
    expect(resolveAppearance({ ...all, pending: undefined, config: undefined, shell: null })).toMatchObject({ preferenceSource: 'cache', preference: 'glass' });
  });

  it('配置已加载时，壳报的 theme 不覆盖配置', () => {
    const r = resolveAppearance({ ...base, config: { theme: 'standard', enabled: true }, shell: shell({ theme: 'glass' }) });
    expect(r).toMatchObject({ preference: 'standard', theme: 'standard', material: 'css' });
  });
});

describe('resolveAppearance 原生材质与标题栏', () => {
  it('壳报了真实材质才 native；material=none 退回 CSS 背景', () => {
    const config = { theme: 'glass' as const, enabled: true };
    expect(resolveAppearance({ ...base, config, shell: shell() })).toMatchObject({ material: 'native', nativeMaterial: 'liquid-glass' });
    expect(resolveAppearance({ ...base, config, shell: shell({ material: 'vibrancy' }) })).toMatchObject({ material: 'native', nativeMaterial: 'vibrancy' });
    expect(resolveAppearance({ ...base, config, shell: shell({ material: 'none' }) })).toMatchObject({ material: 'css', nativeMaterial: 'none' });
  });

  it('标准界面即使壳上着材质也不透明（native 只在 glass 下成立）', () => {
    const r = resolveAppearance({ ...base, config: { theme: 'standard', enabled: true }, shell: shell() });
    expect(r).toMatchObject({ theme: 'standard', material: 'css' });
  });

  it('titlebarInset 跟壳走（物理约束，与风格无关）；全屏时壳报 0', () => {
    expect(resolveAppearance({ ...base, config: { theme: 'standard', enabled: true }, shell: shell({ titlebarInset: 32 }) }).titlebarInset).toBe(32);
    expect(resolveAppearance({ ...base, shell: shell({ titlebarInset: 0 }) }).titlebarInset).toBe(0);
    expect(resolveAppearance(base).titlebarInset).toBe(0);
  });

  it('冷启动待定窗口：壳状态未到时沿用缓存的 native 与让位高度；窗口结束即回落', () => {
    const cached = cache({ material: 'native', titlebarInset: 32 });
    const pending = resolveAppearance({ ...base, cached, shellPending: true });
    expect(pending).toMatchObject({ theme: 'glass', material: 'native', titlebarInset: 32, preferenceSource: 'cache' });
    const expired = resolveAppearance({ ...base, cached, shellPending: false });
    expect(expired).toMatchObject({ theme: 'glass', material: 'css', titlebarInset: 0 });
  });
});

describe('resolveAppearance 减少透明度与折射', () => {
  it('系统减少透明度：偏好 glass 也按标准渲染，偏好保留（设置页据此提示）', () => {
    const r = resolveAppearance({ ...base, config: { theme: 'glass', enabled: true }, systemReducedTransparency: true, chromium: true });
    expect(r).toMatchObject({ preference: 'glass', theme: 'standard', material: 'css', refraction: false, reducedTransparency: true });
  });

  it('壳报 reduceTransparency 同样生效', () => {
    const r = resolveAppearance({ ...base, config: { theme: 'glass', enabled: true }, shell: shell({ reduceTransparency: true }) });
    expect(r).toMatchObject({ theme: 'standard', material: 'css', reducedTransparency: true });
  });

  it('边缘折射只在 Chromium + glass', () => {
    const glass = { ...base, config: { theme: 'glass' as const, enabled: true } };
    expect(resolveAppearance({ ...glass, chromium: true }).refraction).toBe(true);
    expect(resolveAppearance({ ...glass, chromium: false }).refraction).toBe(false);
    expect(resolveAppearance({ ...base, config: { theme: 'standard', enabled: true }, chromium: true }).refraction).toBe(false);
  });

  it('原生玻璃：壳开着开关且此刻是玻璃档才算（标准档 / 减少透明度时不算）', () => {
    const config = { theme: 'glass' as const, enabled: true };
    expect(resolveAppearance({ ...base, config, shell: shell({ nativeGlass: true }) }).nativeGlass).toBe(true);
    expect(resolveAppearance({ ...base, config, shell: shell({ nativeGlass: false }) }).nativeGlass).toBe(false);
    expect(resolveAppearance({ ...base, config: { theme: 'standard', enabled: true }, shell: shell({ nativeGlass: true }) }).nativeGlass).toBe(false);
    expect(resolveAppearance({ ...base, config, shell: shell({ nativeGlass: true }), systemReducedTransparency: true }).nativeGlass).toBe(false);
  });
});

describe('resolveAppearance 配色', () => {
  it('原样透传页面在用的方案；暗色方案 dark=true；与风格 / enabled / 减少透明度无关', () => {
    expect(resolveAppearance({ ...base, palette: 'cyber' })).toMatchObject({ palette: 'cyber', dark: true });
    expect(resolveAppearance({ ...base, palette: 'terracotta', config: { theme: 'glass', enabled: false } })).toMatchObject({ palette: 'terracotta', dark: false, theme: 'standard' });
    expect(resolveAppearance({ ...base, palette: 'nebula', systemReducedTransparency: true })).toMatchObject({ palette: 'nebula', dark: true, theme: 'standard' });
  });
});

describe('planConfigReload（配置与页面不一致 → 重载一次，防循环）', () => {
  const now = 1_000_000;
  const at = (inputs: Partial<AppearanceInputs>) => resolveAppearance({ ...base, ...inputs });
  const glassOcean = at({ config: { theme: 'glass', enabled: true }, palette: 'ocean' });

  it('一致：none（目标照样给出，供清标记）', () => {
    expect(planConfigReload({ current: glassOcean, next: glassOcean, configPalette: 'ocean', guard: null, now })).toEqual({ action: 'none', target: 'glass:ocean', reasons: [] });
  });

  it('配色不同 / 风格不同 → reload；配置里没有配色字段（老后端）不比配色', () => {
    expect(planConfigReload({ current: glassOcean, next: glassOcean, configPalette: 'cyber', guard: null, now })).toMatchObject({ action: 'reload', target: 'glass:cyber', reasons: ['palette'] });
    const standard = at({ config: { theme: 'standard', enabled: true }, palette: 'ocean' });
    expect(planConfigReload({ current: glassOcean, next: standard, configPalette: 'ocean', guard: null, now })).toMatchObject({ action: 'reload', target: 'standard:ocean', reasons: ['theme'] });
    expect(planConfigReload({ current: glassOcean, next: standard, configPalette: undefined, guard: null, now })).toMatchObject({ action: 'reload', target: 'standard:ocean', reasons: ['theme'] });
    expect(planConfigReload({ current: glassOcean, next: glassOcean, configPalette: undefined, guard: null, now }).action).toBe('none');
  });

  it('偏好变了但渲染不变（减少透明度开着）：不重载', () => {
    const reducedGlass = at({ config: { theme: 'glass', enabled: true }, systemReducedTransparency: true });
    const reducedStandard = at({ config: { theme: 'standard', enabled: true }, systemReducedTransparency: true });
    expect(planConfigReload({ current: reducedGlass, next: reducedStandard, configPalette: 'ocean', guard: null, now }).action).toBe('none');
  });

  it('同一目标刚重载过仍不一致 → blocked；目标不同 / 标记过期 → 照常 reload', () => {
    const plan = (guard: { target: string; at: number } | null) => planConfigReload({ current: glassOcean, next: glassOcean, configPalette: 'mint', guard, now }).action;
    expect(plan({ target: 'glass:mint', at: now - 1_500 })).toBe('blocked');
    expect(plan({ target: 'glass:rose', at: now - 1_500 })).toBe('reload');
    expect(plan({ target: 'glass:mint', at: now - RELOAD_GUARD_MS - 1 })).toBe('reload');
    expect(plan({ target: 'glass:mint', at: now + 5_000 })).toBe('reload'); // 时钟倒退：不认
  });

  it('parseReloadGuard 容错', () => {
    expect(parseReloadGuard(JSON.stringify({ target: 'glass:ocean', at: 5 }))).toEqual({ target: 'glass:ocean', at: 5 });
    expect(parseReloadGuard(null)).toBeNull();
    expect(parseReloadGuard('{bad')).toBeNull();
    expect(parseReloadGuard(JSON.stringify({ target: 1, at: 5 }))).toBeNull();
    expect(parseReloadGuard('null')).toBeNull();
  });
});

describe('解析与缓存', () => {
  it('parseShellAppearance 容错：非对象 null、未知材质 none、inset 取整封顶', () => {
    expect(parseShellAppearance(undefined)).toBeNull();
    expect(parseShellAppearance('glass')).toBeNull();
    expect(parseShellAppearance({ theme: 'neon', material: 'chrome', titlebarInset: -3 })).toEqual({ theme: 'standard', material: 'none', titlebarInset: 0, reduceTransparency: false, appearance: null, nativeGlass: false });
    expect(parseShellAppearance({ theme: 'glass', material: 'mica', titlebarInset: 31.6, reduceTransparency: true })).toEqual({ theme: 'glass', material: 'mica', titlebarInset: 32, reduceTransparency: true, appearance: null, nativeGlass: false });
    expect(parseShellAppearance({ titlebarInset: 9999 })?.titlebarInset).toBe(120);
  });

  it('parseShellAppearance 契约 v2：appearance（light|dark，其余 null）与 nativeGlass（只认 true）', () => {
    const v2 = { theme: 'glass', material: 'liquid-glass', titlebarInset: 32, reduceTransparency: false, appearance: 'dark', nativeGlass: true };
    expect(parseShellAppearance(v2)).toEqual(v2);
    expect(parseShellAppearance({ ...v2, appearance: 'dim', nativeGlass: 'yes' })).toMatchObject({ appearance: null, nativeGlass: false });
  });

  it('parseAppearanceConfig：缺字段 / 非法值按默认（glass）；配色认识才带上', () => {
    expect(parseAppearanceConfig(undefined)).toBeUndefined();
    expect(parseAppearanceConfig({ fields: [] })).toEqual({ theme: 'glass', enabled: true });
    expect(parseAppearanceConfig({ fields: [{ key: 'theme', value: 'glass' }, { key: 'enabled', value: false }] })).toEqual({ theme: 'glass', enabled: false });
    expect(parseAppearanceConfig({ fields: [{ key: 'theme', value: 'neon' }] })).toEqual({ theme: 'glass', enabled: true });
    expect(parseAppearanceConfig({ fields: [{ key: 'theme', value: 'standard' }, { key: 'palette', value: 'cyber' }] })).toEqual({ theme: 'standard', enabled: true, palette: 'cyber' });
    expect(parseAppearanceConfig({ fields: [{ key: 'palette', value: 'neon' }] })).toEqual({ theme: 'glass', enabled: true });
  });

  it('首帧缓存往返；版本不符/脏值丢弃', () => {
    const resolved = resolveAppearance({ ...base, config: { theme: 'glass', enabled: true }, shell: shell(), chromium: true });
    const text = JSON.stringify(toCachedAppearance(resolved));
    expect(parseCachedAppearance(text)).toEqual({ v: 1, preference: 'glass', theme: 'glass', material: 'native', refraction: true, titlebarInset: 32 });
    expect(parseCachedAppearance(null)).toBeNull();
    expect(parseCachedAppearance('{bad json')).toBeNull();
    expect(parseCachedAppearance(JSON.stringify({ v: 2, preference: 'glass', theme: 'glass' }))).toBeNull();
  });

  it('applyAppearanceToElement 只写三个 data 属性（原生玻璃生效时多一个）与 --cpm-titlebar-inset', () => {
    const attrs: Record<string, string> = {};
    const props: Record<string, string> = {};
    const el = {
      setAttribute: (k: string, v: string) => (attrs[k] = v),
      removeAttribute: (k: string) => delete attrs[k],
      style: { setProperty: (k: string, v: string) => (props[k] = v) },
    } as unknown as HTMLElement;
    applyAppearanceToElement(el, resolveAppearance({ ...base, config: { theme: 'standard', enabled: true } }));
    expect(attrs).toEqual({ 'data-cpm-theme': 'standard', 'data-cpm-material': 'css', 'data-cpm-refraction': 'off' });
    expect(props).toEqual({ '--cpm-titlebar-inset': '0px' });
    applyAppearanceToElement(el, resolveAppearance({ ...base, config: { theme: 'glass', enabled: true }, shell: shell({ nativeGlass: true }) }));
    expect(attrs).toEqual({ 'data-cpm-theme': 'glass', 'data-cpm-material': 'native', 'data-cpm-refraction': 'off', 'data-cpm-native-glass': 'on' });
    applyAppearanceToElement(el, resolveAppearance({ ...base, config: { theme: 'glass', enabled: true }, shell: shell({ nativeGlass: false }) }));
    expect(attrs).not.toHaveProperty('data-cpm-native-glass');
  });
});

describe('isChromiumEngine', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  it('Chrome / Edge / WebView2 / Headless 是；Safari / WKWebView / Firefox / iOS Chrome 不是', () => {
    expect(isChromiumEngine({ userAgent: `${mac} Chrome/140.0.0.0 Safari/537.36` })).toBe(true);
    expect(isChromiumEngine({ userAgent: `${mac} Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0` })).toBe(true);
    expect(isChromiumEngine({ userAgent: `${mac} HeadlessChrome/140.0.0.0 Safari/537.36` })).toBe(true);
    expect(isChromiumEngine({ userAgent: 'x', userAgentData: { brands: [{ brand: 'Microsoft Edge WebView2' }, { brand: 'Chromium' }] } })).toBe(true);
    expect(isChromiumEngine({ userAgent: `${mac} Version/26.0 Safari/605.1.15` })).toBe(false);
    expect(isChromiumEngine({ userAgent: mac })).toBe(false); // WKWebView（无 Safari/Version 段）
    expect(isChromiumEngine({ userAgent: 'Mozilla/5.0 (Macintosh; rv:140.0) Gecko/20100101 Firefox/140.0' })).toBe(false);
    expect(isChromiumEngine({ userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/140.0 Mobile/15E148 Safari/604.1' })).toBe(false);
    expect(isChromiumEngine(undefined)).toBe(false);
  });
});

// ─── index.html 首帧内联脚本：与 resolveAppearance 同口径 ─────────────────────

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
const inline = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

function runFirstFrame(opts: { shell?: unknown; cached?: CachedAppearance | null; reduced?: boolean }) {
  const attrs: Record<string, string> = {};
  const props: Record<string, string> = {};
  const storage = new Map<string, string>();
  if (opts.cached) storage.set(APPEARANCE_CACHE_KEY, JSON.stringify(opts.cached));
  const sandbox: Record<string, unknown> = {
    document: { documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v), style: { setProperty: (k: string, v: string) => (props[k] = v) } } },
    localStorage: { getItem: (k: string) => storage.get(k) ?? null },
    JSON,
    Math,
  };
  sandbox.window = { ...sandbox, __CPM_SHELL_APPEARANCE__: opts.shell, matchMedia: () => ({ matches: opts.reduced === true }) };
  vm.runInNewContext(inline, sandbox);
  return { theme: attrs['data-cpm-theme'], material: attrs['data-cpm-material'], refraction: attrs['data-cpm-refraction'], nativeGlass: attrs['data-cpm-native-glass'], inset: props['--cpm-titlebar-inset'] };
}

describe('index.html 首帧脚本', () => {
  it('存在内联脚本', () => {
    expect(inline).toContain('__CPM_SHELL_APPEARANCE__');
    expect(inline).toContain(APPEARANCE_CACHE_KEY);
  });

  const cases: Array<{ name: string; shell?: ShellAppearance; cached?: CachedAppearance | null; reduced?: boolean }> = [
    { name: '首次打开（无缓存、无壳）' },
    { name: '浏览器，上次玻璃', cached: cache({ refraction: true }) },
    { name: '浏览器，上次玻璃但系统减少透明度', cached: cache(), reduced: true },
    { name: '桌面壳文档开始注入：玻璃 + Liquid Glass + 32px', shell: shell() },
    { name: '桌面壳：标准（inset 0）', shell: shell({ theme: 'standard', titlebarInset: 0 }) },
    { name: '桌面壳：材质失败 none', shell: shell({ material: 'none' }) },
    { name: '桌面壳：壳报减少透明度', shell: shell({ reduceTransparency: true }) },
    { name: '桌面壳优先于缓存', shell: shell({ theme: 'standard', titlebarInset: 0 }), cached: cache({ material: 'native', titlebarInset: 32 }) },
    { name: '老缓存（改版前缺省的标准界面）', cached: cache({ preference: 'standard', theme: 'standard' }) },
    { name: '桌面壳 v2：原生玻璃开着', shell: shell({ nativeGlass: true, appearance: 'dark' }) },
    { name: '桌面壳 v2：原生玻璃开着但减少透明度', shell: shell({ nativeGlass: true, reduceTransparency: true }) },
    { name: '桌面壳 v2：标准档（开关必关）', shell: shell({ theme: 'standard', titlebarInset: 0, nativeGlass: false, appearance: 'light' }) },
  ];
  it.each(cases)('$name', ({ shell: shellState, cached, reduced }) => {
    const out = runFirstFrame({ shell: shellState, cached, reduced });
    // 首帧：配置尚未加载；无壳时若缓存是 native/让位即处于待定窗口
    const pending = shellState === undefined && cached != null && (cached.material === 'native' || cached.titlebarInset > 0);
    const resolved = resolveAppearance({
      ...base,
      shell: shellState ?? null,
      cached: cached ?? null,
      shellPending: pending,
      systemReducedTransparency: reduced === true,
      chromium: cached?.refraction === true,
    });
    expect(out).toEqual({ theme: resolved.theme, material: resolved.material, refraction: resolved.refraction ? 'on' : 'off', nativeGlass: resolved.nativeGlass ? 'on' : undefined, inset: `${resolved.titlebarInset}px` });
  });
});

// ─── 透明度 ───────────────────────────────────────────────────────────────

describe('透明度口径', () => {
  it('取值范围 / 默认值与 @cpmo/core 一致（读 core 源码核对），键名与防抖按约定', () => {
    const core = fs.readFileSync(path.resolve(__dirname, '../../../packages/core/src/plugins/appearance/index.ts'), 'utf8');
    const constant = (name: string): number => Number(new RegExp(`export const ${name} = (\\d+);`).exec(core)?.[1]);
    expect(constant('APPEARANCE_TRANSPARENCY_MIN')).toBe(TRANSPARENCY_MIN);
    expect(constant('APPEARANCE_TRANSPARENCY_MAX')).toBe(TRANSPARENCY_MAX);
    expect(constant('DEFAULT_APPEARANCE_TRANSPARENCY')).toBe(DEFAULT_TRANSPARENCY);
    expect([TRANSPARENCY_MIN, DEFAULT_TRANSPARENCY, TRANSPARENCY_MAX]).toEqual([0, 50, 100]);
    expect(TRANSPARENCY_CACHE_KEY).toBe('cpm-harness.transparency.v1');
    expect(TRANSPARENCY_ATTR).toBe('data-cpm-transparency');
    expect(TRANSPARENCY_VAR).toBe('--cpm-glass-transparency');
    expect(TRANSPARENCY_WRITE_DEBOUNCE_MS).toBe(400);
  });

  it('规范化与 core 同表：有限数值夹紧取整，其余 undefined', () => {
    expect([0, 50, 100, 37.4, 37.5, 150, -5, -0.4, 99.6].map((value) => normalizeTransparency(value))).toEqual([0, 50, 100, 37, 38, 100, 0, 0, 100]);
    for (const bad of ['50', '', null, undefined, NaN, Infinity, {}, [50], true]) expect(normalizeTransparency(bad)).toBeUndefined();
  });

  it('首帧缓存：{v:1,value} 往返；版本不符 / 脏值 / 坏 JSON 回 undefined，越界值夹紧', () => {
    expect(serializeTransparency(73)).toBe('{"v":1,"value":73}');
    expect(parseCachedTransparency(serializeTransparency(73))).toBe(73);
    expect(parseCachedTransparency('{"v":1,"value":180}')).toBe(100);
    for (const bad of [null, '', '{', '{"v":2,"value":40}', '{"v":1,"value":"40"}', 'null', '40']) expect(parseCachedTransparency(bad)).toBeUndefined();
  });

  it('配置解析：透明度夹紧取整；缺字段 / 非数值时不带这个键', () => {
    expect(parseAppearanceConfig({ fields: [{ key: 'transparency', value: 72.6 }] })).toEqual({ theme: 'glass', enabled: true, transparency: 73 });
    expect(parseAppearanceConfig({ fields: [{ key: 'transparency', value: 400 }] })?.transparency).toBe(100);
    expect(parseAppearanceConfig({ fields: [{ key: 'transparency', value: 'max' }] })).toEqual({ theme: 'glass', enabled: true });
  });

  it('来源优先级：乐观值 > 配置 > 首帧缓存 > 默认 50；与风格 / 减少透明度无关（样式自己只在玻璃档认它）', () => {
    const config = { theme: 'glass' as const, enabled: true, transparency: 20 };
    expect(resolveAppearance(base).transparency).toBe(50);
    expect(resolveAppearance({ ...base, cachedTransparency: 90 }).transparency).toBe(90);
    expect(resolveAppearance({ ...base, cachedTransparency: 90, config }).transparency).toBe(20);
    expect(resolveAppearance({ ...base, cachedTransparency: 90, config, pendingTransparency: 64 }).transparency).toBe(64);
    expect(resolveAppearance({ ...base, config: { theme: 'standard', enabled: true, transparency: 20 }, systemReducedTransparency: true })).toMatchObject({ theme: 'standard', transparency: 20 });
    // 老后端（配置里没有透明度）：按缓存
    expect(resolveAppearance({ ...base, cachedTransparency: 90, config: { theme: 'glass', enabled: true } }).transparency).toBe(90);
  });

  it('applyTransparencyToElement：默认值撤掉属性与变量；其余写 0–100 整数的属性 + 0–1 的变量', () => {
    const attrs: Record<string, string> = {};
    const props: Record<string, string> = {};
    const el = {
      setAttribute: (k: string, v: string) => (attrs[k] = v),
      removeAttribute: (k: string) => delete attrs[k],
      style: { setProperty: (k: string, v: string) => (props[k] = v), removeProperty: (k: string) => delete props[k] },
    } as unknown as HTMLElement;
    applyTransparencyToElement(el, 73);
    expect(attrs).toEqual({ 'data-cpm-transparency': '73' });
    expect(props).toEqual({ '--cpm-glass-transparency': '0.73' });
    applyTransparencyToElement(el, 0);
    expect(attrs).toEqual({ 'data-cpm-transparency': '0' });
    expect(props).toEqual({ '--cpm-glass-transparency': '0' });
    applyTransparencyToElement(el, 50);
    expect(attrs).toEqual({});
    expect(props).toEqual({});
  });
});

const transparencyScript = /<script data-cpm-first-frame="transparency">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

function runTransparencyFirstFrame(opts: { cache?: string | null; throwOnRead?: boolean } = {}) {
  const attrs: Record<string, string> = {};
  const props: Record<string, string> = {};
  const sandbox: Record<string, unknown> = {
    document: { documentElement: { setAttribute: (k: string, v: string) => (attrs[k] = v), style: { setProperty: (k: string, v: string) => (props[k] = v) } } },
    localStorage: {
      getItem: (key: string) => {
        if (opts.throwOnRead) throw new Error('SecurityError');
        return key === TRANSPARENCY_CACHE_KEY ? (opts.cache ?? null) : null;
      },
    },
    JSON,
    Math,
    String,
    isFinite,
  };
  vm.runInNewContext(transparencyScript, sandbox);
  return { attrs, props };
}

describe('index.html 透明度首帧脚本', () => {
  it('存在，读的是 TRANSPARENCY_CACHE_KEY', () => {
    expect(transparencyScript).toContain(TRANSPARENCY_CACHE_KEY);
    expect(transparencyScript).toContain(TRANSPARENCY_ATTR);
    expect(transparencyScript).toContain(TRANSPARENCY_VAR);
  });

  it.each([
    { name: '没缓存', cache: null },
    { name: '默认值', cache: serializeTransparency(50) },
    { name: '最实', cache: serializeTransparency(0) },
    { name: '最通透', cache: serializeTransparency(100) },
    { name: '中间值', cache: serializeTransparency(73) },
    { name: '越界（夹紧）', cache: '{"v":1,"value":180}' },
    { name: '小数（取整）', cache: '{"v":1,"value":36.6}' },
    { name: '版本不符', cache: '{"v":2,"value":80}' },
    { name: '非数值', cache: '{"v":1,"value":"80"}' },
    { name: '坏 JSON', cache: '{' },
  ])('$name：与 applyTransparencyToElement(缓存解析值 ?? 默认) 写出同样的属性与变量', ({ cache: text }) => {
    const out = runTransparencyFirstFrame({ cache: text });
    const attrs: Record<string, string> = {};
    const props: Record<string, string> = {};
    applyTransparencyToElement(
      { setAttribute: (k: string, v: string) => (attrs[k] = v), removeAttribute: (k: string) => delete attrs[k], style: { setProperty: (k: string, v: string) => (props[k] = v), removeProperty: (k: string) => delete props[k] } } as unknown as HTMLElement,
      parseCachedTransparency(text) ?? DEFAULT_TRANSPARENCY,
    );
    expect(out).toEqual({ attrs, props });
  });

  it('localStorage 抛错：什么都不写、不抛', () => {
    expect(runTransparencyFirstFrame({ throwOnRead: true })).toEqual({ attrs: {}, props: {} });
  });
});
