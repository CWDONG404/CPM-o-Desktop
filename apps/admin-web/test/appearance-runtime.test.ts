/**
 * 外观运行时（theme/appearance.ts，每个用例重新载入模块 + 假 window / document / 存储 / 配置接口）：
 * - installAppearance：按首帧摆的方案校正变量、刷新配色缓存；不认识的方案撤回原值；壳报的明暗冲突只记日志；
 * - applyAppearanceConfig：一致就地应用（清防循环标记）；风格 / 配色不一致 → 改两份首帧缓存后重载一次；
 *   同一目标刚重载过仍不一致 → 不再重载，退回就地应用（防循环）；
 * - setTheme / setPalette：写配置 → 回读确认 → 更新首帧缓存 → reload；生效值不对（配置文件锁定）时抛错、不动缓存、不重载；
 * - 透明度：installAppearance 按首帧缓存摆属性 / 变量；setTransparency 当场改 <html> + 首帧缓存 + store、写配置防抖 400ms（同一窗口一次 PUT、
 *   同一个 Promise）、成功后让配置缓存失效、失败退回配置值并 reject、从不重载；别处改了配置就地同步（本页有没写完的改动时以本页为准）；
 *   setTheme / setPalette 重载前先把没写完的透明度写进配置。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { derivePalette, getPalette, parseCachedPalette, serializePalette, toCachedPalette, PALETTE_CACHE_KEY, PALETTE_STYLE_ATTR } from '../src/theme/palettes';

const api = vi.hoisted(() => ({
  config: { theme: 'glass', enabled: true, palette: 'ocean' } as Record<string, unknown>,
  /** 模拟配置文件锁定：这些键写了不生效。 */
  locked: new Set<string>(),
  puts: [] as Array<Record<string, unknown>>,
  /** 模拟接口报错（如配置文件锁定时的 400）。 */
  failPut: null as Error | null,
}));

vi.mock('../src/api/admin', () => ({
  updateConfigNamespace: vi.fn(async (_namespace: string, values: Record<string, unknown>) => {
    api.puts.push(values);
    if (api.failPut !== null) throw api.failPut;
    for (const [key, value] of Object.entries(values)) if (!api.locked.has(key)) api.config[key] = value;
    return { namespace: 'appearance', version: api.puts.length + 1 };
  }),
  fetchConfigNamespace: vi.fn(async () => ({ namespace: 'appearance', fields: Object.entries(api.config).map(([key, value]) => ({ key, value })) })),
}));

class MemoryStorage {
  map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

interface FakeStyle {
  attrs: Record<string, string>;
  textContent: string;
  setAttribute(k: string, v: string): void;
  remove(): void;
}

function setupDom(opts: { palette?: unknown; shell?: unknown; cache?: Record<string, string> } = {}) {
  const attrs: Record<string, string> = {};
  const styles: FakeStyle[] = [];
  const makeStyle = (): FakeStyle => {
    const el: FakeStyle = {
      attrs: {},
      textContent: '',
      setAttribute: (k, v) => (el.attrs[k] = v),
      remove: () => styles.splice(styles.indexOf(el), 1),
    };
    return el;
  };
  const root = {
    setAttribute: (k: string, v: string) => (attrs[k] = v),
    removeAttribute: (k: string) => delete attrs[k],
    style: { setProperty: vi.fn() },
    appendChild: (el: FakeStyle) => styles.push(el),
  };
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  for (const [key, value] of Object.entries(opts.cache ?? {})) local.setItem(key, value);
  const reload = vi.fn();
  const listeners: Record<string, Array<(event: unknown) => void>> = {};
  const win = {
    localStorage: local,
    sessionStorage: session,
    location: { reload },
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko)' },
    matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
    addEventListener: (type: string, fn: (event: unknown) => void) => (listeners[type] ??= []).push(fn),
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
    __CPM_PALETTE__: opts.palette,
    __CPM_SHELL_APPEARANCE__: opts.shell,
  };
  const doc = {
    documentElement: root,
    head: { appendChild: (el: FakeStyle) => styles.push(el) },
    defaultView: win,
    createElement: () => makeStyle(),
    querySelector: (selector: string) => (selector === `style[${PALETTE_STYLE_ATTR}]` ? (styles.find((el) => PALETTE_STYLE_ATTR in el.attrs) ?? null) : null),
    querySelectorAll: (selector: string) => (selector === `style[${PALETTE_STYLE_ATTR}]` ? styles.filter((el) => PALETTE_STYLE_ATTR in el.attrs) : []),
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  return { attrs, styles, local, session, reload, win, listeners };
}

/** 模拟首帧脚本已按某个方案摆好（缓存对象 + 一份样式）。 */
function firstFrame(id: string, patch: Partial<ReturnType<typeof toCachedPalette>> = {}) {
  return { ...toCachedPalette(derivePalette(getPalette(id))), ...patch };
}

async function load() {
  vi.resetModules();
  return import('../src/theme/appearance');
}

const descriptor = (values: Record<string, unknown>) => ({ fields: Object.entries(values).map(([key, value]) => ({ key, value })) });

beforeEach(() => {
  api.config = { theme: 'glass', enabled: true, palette: 'ocean' };
  api.locked = new Set();
  api.puts = [];
  api.failPut = null;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('installAppearance × 配色', () => {
  it('首帧方案 → store.palette / dark；按本表校正样式与方案对象，刷新配色缓存', async () => {
    const stale = firstFrame('cyber', { vars: { '--cpm-pal-accent': '#000000' } });
    const env = setupDom({ palette: stale });
    const m = await load();
    m.installAppearance();
    expect(m.useAppearanceStore.getState().resolved).toMatchObject({ palette: 'cyber', dark: true });
    expect(env.attrs).toMatchObject({ 'data-cpm-palette': 'cyber', 'data-cpm-dark': '' });
    expect(env.styles).toHaveLength(1);
    expect(env.styles[0]!.textContent).toContain(`--cpm-pal-accent:${getPalette('cyber').tokens.accent};`);
    expect(parseCachedPalette(env.local.getItem(PALETTE_CACHE_KEY))).toEqual(toCachedPalette(derivePalette(getPalette('cyber'))));
    expect((env.win.__CPM_PALETTE__ as { vars: Record<string, string> }).vars['--cpm-pal-accent']).toBe(getPalette('cyber').tokens.accent);
  });

  it('没有方案对象（首帧脚本没跑）：按原值（陶土）渲染，不写配色', async () => {
    const env = setupDom();
    const m = await load();
    m.installAppearance();
    expect(m.useAppearanceStore.getState().resolved.palette).toBe('terracotta');
    expect(env.styles).toHaveLength(0);
    expect(env.local.getItem(PALETTE_CACHE_KEY)).toBeNull();
  });

  it('不认识的方案：撤掉首帧写的样式与属性（JS 常量按原值走，CSS 也回原值）', async () => {
    const env = setupDom({ palette: { v: 1, id: 'neon', vars: {} } });
    env.attrs['data-cpm-palette'] = 'neon';
    env.styles.push({ attrs: { [PALETTE_STYLE_ATTR]: '' }, textContent: ':where(:root){}', setAttribute: () => undefined, remove: () => env.styles.splice(0, 1) });
    const m = await load();
    m.installAppearance();
    expect(env.styles).toHaveLength(0);
    expect(env.attrs['data-cpm-palette']).toBeUndefined();
    expect(m.useAppearanceStore.getState().resolved.palette).toBe('terracotta');
  });

  it('壳 v2 报的明暗与首帧配色冲突：以首帧为准，只记一条日志；nativeGlass 写 data-cpm-native-glass', async () => {
    const env = setupDom({ palette: firstFrame('ocean'), shell: { theme: 'glass', material: 'liquid-glass', titlebarInset: 32, reduceTransparency: false, appearance: 'dark', nativeGlass: true } });
    const m = await load();
    m.installAppearance();
    expect(m.useAppearanceStore.getState().resolved).toMatchObject({ palette: 'ocean', dark: false, nativeGlass: true, theme: 'glass', material: 'native' });
    expect(env.attrs).toMatchObject({ 'data-cpm-palette': 'ocean', 'data-cpm-native-glass': 'on' });
    expect(env.attrs['data-cpm-dark']).toBeUndefined();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

describe('applyAppearanceConfig（配置 → 页面）', () => {
  it('一致：就地应用、清防循环标记、不重载', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    env.session.setItem('cpm-harness.appearance.reload', JSON.stringify({ target: 'glass:ocean', at: Date.now() }));
    const m = await load();
    m.installAppearance();
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'ocean' })))).toBe(false);
    expect(env.reload).not.toHaveBeenCalled();
    expect(m.useAppearanceStore.getState().resolved.preferenceSource).toBe('config');
    expect(env.session.getItem('cpm-harness.appearance.reload')).toBeNull();
  });

  it('配色不一致：改配色缓存 + 记防循环标记后重载，store 不动（不闪就地切换）', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    m.installAppearance();
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'nebula' })))).toBe(true);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(parseCachedPalette(env.local.getItem(PALETTE_CACHE_KEY))?.id).toBe('nebula');
    expect(JSON.parse(env.session.getItem('cpm-harness.appearance.reload') ?? 'null')).toMatchObject({ target: 'glass:nebula' });
    expect(m.useAppearanceStore.getState().inputs.config).toBeUndefined();
    // 重载前再来一次配置：不重复重载
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'nebula' })))).toBe(true);
    expect(env.reload).toHaveBeenCalledTimes(1);
  });

  it('风格不一致（别处关了液态玻璃）：外观缓存改成标准后重载', async () => {
    const env = setupDom({ palette: firstFrame('ocean'), cache: { 'cpm-harness.appearance.v1': JSON.stringify({ v: 1, preference: 'glass', theme: 'glass', material: 'css', refraction: false, titlebarInset: 0 }) } });
    const m = await load();
    m.installAppearance();
    expect(m.useAppearanceStore.getState().resolved.theme).toBe('glass');
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'standard', enabled: true, palette: 'ocean' })))).toBe(true);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(env.local.getItem('cpm-harness.appearance.v1') ?? 'null')).toMatchObject({ preference: 'standard', theme: 'standard' });
  });

  it('防循环：同一目标刚重载过仍不一致 → 不再重载，就地应用并记日志', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    env.session.setItem('cpm-harness.appearance.reload', JSON.stringify({ target: 'glass:mint', at: Date.now() - 800 }));
    const m = await load();
    m.installAppearance();
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'mint' })))).toBe(false);
    expect(env.reload).not.toHaveBeenCalled();
    expect(m.useAppearanceStore.getState().inputs.config?.palette).toBe('mint');
    expect(m.useAppearanceStore.getState().resolved.palette).toBe('ocean');
    expect(console.warn).toHaveBeenCalled();
  });

  it('enabled=false 只强制标准界面，配色照常比对（不因它回落缺省配色）', async () => {
    const env = setupDom({ palette: firstFrame('rose'), cache: { 'cpm-harness.appearance.v1': JSON.stringify({ v: 1, preference: 'standard', theme: 'standard', material: 'css', refraction: false, titlebarInset: 0 }) } });
    const m = await load();
    m.installAppearance();
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: false, palette: 'rose' })))).toBe(false);
    expect(env.reload).not.toHaveBeenCalled();
    expect(m.useAppearanceStore.getState().resolved).toMatchObject({ theme: 'standard', palette: 'rose' });
  });
});

describe('setTheme / setPalette', () => {
  it('setPalette：写 palette → 回读确认 → 配色缓存 = 新方案的派生结果 → 重载', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    m.installAppearance();
    await m.setPalette('aurora');
    expect(api.puts).toEqual([{ palette: 'aurora' }]);
    expect(env.local.getItem(PALETTE_CACHE_KEY)).toBe(serializePalette(derivePalette(getPalette('aurora'))));
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.session.getItem('cpm-harness.appearance.reload')).toBeNull();
  });

  it('setTheme：写 theme → 回读确认 → 外观缓存改成新风格 → 重载；enabled 不在这里管', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    m.installAppearance();
    await m.setTheme('standard');
    expect(api.puts).toEqual([{ theme: 'standard' }]);
    expect(JSON.parse(env.local.getItem('cpm-harness.appearance.v1') ?? 'null')).toMatchObject({ preference: 'standard', theme: 'standard' });
    expect(env.reload).toHaveBeenCalledTimes(1);
  });

  it('生效值不是所选（配置文件锁定 / enabled 关着）：抛 AppearanceNotAppliedError，不动缓存、不重载', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    m.installAppearance();
    const before = env.local.getItem(PALETTE_CACHE_KEY);
    api.locked.add('palette');
    await expect(m.setPalette('mint')).rejects.toBeInstanceOf(m.AppearanceNotAppliedError);
    expect(env.local.getItem(PALETTE_CACHE_KEY)).toBe(before);
    api.config.enabled = false;
    await expect(m.setTheme('glass')).rejects.toMatchObject({ name: 'AppearanceNotAppliedError', field: 'theme' });
    expect(env.reload).not.toHaveBeenCalled();
  });

  it('未知取值直接拒绝，不发请求', async () => {
    setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    await expect(m.setPalette('neon')).rejects.toBeInstanceOf(TypeError);
    await expect(m.setTheme('neon' as never)).rejects.toBeInstanceOf(TypeError);
    expect(api.puts).toEqual([]);
  });
});

// ─── 透明度（不重载） ─────────────────────────────────────────────────────────

/** 假 <html> 的 style：记下 set / remove（setupDom 的 style 只有 setProperty 的 spy）。 */
function trackStyle(env: ReturnType<typeof setupDom>) {
  const props: Record<string, string> = {};
  const root = (env.win as unknown as { document?: Document }).document?.documentElement ?? (document.documentElement as unknown as HTMLElement);
  (root as unknown as { style: unknown }).style = { setProperty: (k: string, v: string) => (props[k] = v), removeProperty: (k: string) => delete props[k] };
  return props;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe('透明度', () => {
  it('installAppearance：首帧缓存不是默认值 → 属性 + 变量 + store；默认值 / 没缓存什么都不写', async () => {
    const env = setupDom({ palette: firstFrame('ocean'), cache: { 'cpm-harness.transparency.v1': JSON.stringify({ v: 1, value: 73 }) } });
    const props = trackStyle(env);
    const m = await load();
    m.installAppearance();
    expect(m.useAppearanceStore.getState().resolved.transparency).toBe(73);
    expect(env.attrs['data-cpm-transparency']).toBe('73');
    expect(props['--cpm-glass-transparency']).toBe('0.73');
    const plain = setupDom({ palette: firstFrame('ocean') });
    const plainProps = trackStyle(plain);
    const m2 = await load();
    m2.installAppearance();
    expect(m2.useAppearanceStore.getState().resolved.transparency).toBe(50);
    expect(plain.attrs['data-cpm-transparency']).toBeUndefined();
    expect(plainProps['--cpm-glass-transparency']).toBeUndefined();
    expect(plain.local.getItem('cpm-harness.transparency.v1')).toBe(JSON.stringify({ v: 1, value: 50 }));
  });

  it('setTransparency：当场改 <html> / 首帧缓存 / store；写配置防抖——400ms 内的多次调用只 PUT 一次最后的值、拿到同一个 Promise；不重载', async () => {
    vi.useFakeTimers();
    const env = setupDom({ palette: firstFrame('ocean') });
    const props = trackStyle(env);
    vi.resetModules();
    const qc = await import('../src/queryClient');
    const invalidate = vi.spyOn(qc.queryClient, 'invalidateQueries').mockResolvedValue(undefined);
    const m = await import('../src/theme/appearance');
    m.installAppearance();
    const first = m.setTransparency(80);
    expect(env.attrs['data-cpm-transparency']).toBe('80');
    expect(props['--cpm-glass-transparency']).toBe('0.8');
    expect(env.local.getItem('cpm-harness.transparency.v1')).toBe(JSON.stringify({ v: 1, value: 80 }));
    expect(m.useAppearanceStore.getState().resolved.transparency).toBe(80);
    vi.advanceTimersByTime(250);
    const second = m.setTransparency(91.6);
    expect(second).toBe(first);
    expect(env.attrs['data-cpm-transparency']).toBe('92');
    vi.advanceTimersByTime(399);
    expect(api.puts).toEqual([]);
    vi.advanceTimersByTime(1);
    await flush();
    await first;
    expect(api.puts).toEqual([{ transparency: 92 }]);
    expect(api.config.transparency).toBe(92);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['config', 'appearance'] });
    expect(env.reload).not.toHaveBeenCalled();
    // 拖回默认值：属性与变量撤掉（DOM 与改版前一致）
    const back = m.setTransparency(50);
    expect(back).not.toBe(first);
    expect(env.attrs['data-cpm-transparency']).toBeUndefined();
    expect(props['--cpm-glass-transparency']).toBeUndefined();
    await vi.advanceTimersByTimeAsync(400);
    await back;
    expect(api.puts).toEqual([{ transparency: 92 }, { transparency: 50 }]);
    expect(env.reload).not.toHaveBeenCalled();
  });

  it('写入失败（如配置文件锁定）：Promise reject，退回配置里的值（<html> 与缓存跟着改回）', async () => {
    vi.useFakeTimers();
    const env = setupDom({ palette: firstFrame('ocean') });
    trackStyle(env);
    const m = await load();
    m.installAppearance();
    m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'ocean', transparency: 30 })));
    expect(env.attrs['data-cpm-transparency']).toBe('30');
    api.failPut = new Error('「透明度」由配置文件 /x.json 提供');
    const write = m.setTransparency(90);
    const settled = write.then(() => 'ok', (error: unknown) => error);
    expect(env.attrs['data-cpm-transparency']).toBe('90');
    await vi.advanceTimersByTimeAsync(400);
    expect(await settled).toBe(api.failPut);
    expect(m.useAppearanceStore.getState().resolved.transparency).toBe(30);
    expect(env.attrs['data-cpm-transparency']).toBe('30');
    expect(env.local.getItem('cpm-harness.transparency.v1')).toBe(JSON.stringify({ v: 1, value: 30 }));
    expect(env.reload).not.toHaveBeenCalled();
  });

  it('非数值直接拒绝，不改页面、不发请求', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    m.installAppearance();
    await expect(m.setTransparency(Number.NaN)).rejects.toBeInstanceOf(TypeError);
    await expect(m.setTransparency('80' as unknown as number)).rejects.toBeInstanceOf(TypeError);
    expect(env.attrs['data-cpm-transparency']).toBeUndefined();
    expect(api.puts).toEqual([]);
  });

  it('别处改了配置：就地同步（不重载）；本页有没写完的改动时以本页为准，写完、配置对上后撤掉乐观值', async () => {
    vi.useFakeTimers();
    const env = setupDom({ palette: firstFrame('ocean') });
    const props = trackStyle(env);
    const m = await load();
    m.installAppearance();
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'ocean', transparency: 12 })))).toBe(false);
    expect(env.attrs['data-cpm-transparency']).toBe('12');
    expect(props['--cpm-glass-transparency']).toBe('0.12');
    expect(env.local.getItem('cpm-harness.transparency.v1')).toBe(JSON.stringify({ v: 1, value: 12 }));
    // 本页在拖：别处来的旧值不覆盖
    const write = m.setTransparency(70);
    m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'ocean', transparency: 12 })));
    expect(m.useAppearanceStore.getState().resolved.transparency).toBe(70);
    await vi.advanceTimersByTimeAsync(400);
    await write;
    // 写完后回读到新值：乐观值撤掉，改由配置决定
    m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'ocean', transparency: 70 })));
    expect(m.useAppearanceStore.getState().inputs.pendingTransparency).toBeUndefined();
    expect(m.useAppearanceStore.getState().resolved.transparency).toBe(70);
    // 之后别处又改：跟着变
    m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'ocean', transparency: 100 })));
    expect(env.attrs['data-cpm-transparency']).toBe('100');
    expect(env.reload).not.toHaveBeenCalled();
  });

  it('配色不一致要重载时：透明度首帧缓存写成配置值，重载后首帧就对', async () => {
    const env = setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    m.installAppearance();
    expect(m.applyAppearanceConfig(m.parseAppearanceConfig(descriptor({ theme: 'glass', enabled: true, palette: 'cyber', transparency: 85 })))).toBe(true);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.local.getItem('cpm-harness.transparency.v1')).toBe(JSON.stringify({ v: 1, value: 85 }));
  });

  it('setTheme / setPalette：重载前先把没写完的透明度写进配置（顺序：透明度 → 风格）', async () => {
    vi.useFakeTimers();
    const env = setupDom({ palette: firstFrame('ocean') });
    const m = await load();
    m.installAppearance();
    void m.setTransparency(64);
    await m.setTheme('standard');
    expect(api.puts).toEqual([{ transparency: 64 }, { theme: 'standard' }]);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.local.getItem('cpm-harness.transparency.v1')).toBe(JSON.stringify({ v: 1, value: 64 }));
    // 透明度写失败不拦切换
    const env2 = setupDom({ palette: firstFrame('ocean') });
    const m2 = await load();
    m2.installAppearance();
    const write = m2.setTransparency(20).catch((error: unknown) => error);
    api.failPut = new Error('boom');
    await expect(m2.setPalette('mint')).rejects.toThrow('boom');
    expect(await write).toBeInstanceOf(Error);
    api.failPut = null;
    await m2.setPalette('mint');
    expect(env2.reload).toHaveBeenCalledTimes(1);
  });
});
