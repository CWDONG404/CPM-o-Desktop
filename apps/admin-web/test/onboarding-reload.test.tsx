/**
 * 引导向导 · 外观步整页重载后仍在本步（真的 setTheme / setPalette + 假配置接口 + 假 window.location）：
 * - 点选配色 / 风格 → 写配置 → 回读确认 → 首帧缓存改成新外观 → location.reload()（原地重载，不导航）→ URL 仍是 ?step=appearance，
 *   按同一 URL 重新挂载向导页还是外观步；没写 cpm-onboarding.done；pagehide 记下的滚动位置重载后读得到；
 * - AppearanceNotAppliedError（配置文件锁定）：不重载（也就没有 pagehide、不记滚动）、错误交给 onError 由步骤就地显示；
 * - 从外观步往下走到完成页才写完成标记，此后开始页不再拦截；
 * - 页面级：服务端渲染 /onboarding?step=<key|旧下标>（= 重载后的首帧）落在对应步骤、步骤栏当前项与步数；
 * - 滚动记录：只认同一步、TTL 内，脏值 / 过期 / 位置 0 都清掉。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PALETTE_CACHE_KEY, parseCachedPalette } from '../src/theme/palettes';

const api = vi.hoisted(() => ({
  config: { theme: 'glass', enabled: true, palette: 'ocean' } as Record<string, unknown>,
  /** 模拟配置文件锁定：这些键写了不生效。 */
  locked: new Set<string>(),
  puts: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/api/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/admin')>();
  return {
    ...actual,
    updateConfigNamespace: vi.fn(async (_namespace: string, values: Record<string, unknown>) => {
      api.puts.push(values);
      for (const [key, value] of Object.entries(values)) if (!api.locked.has(key)) api.config[key] = value;
      return { namespace: 'appearance', version: api.puts.length + 1 };
    }),
    fetchConfigNamespace: vi.fn(async () => ({ namespace: 'appearance', label: '外观', version: api.puts.length + 1, fields: Object.entries(api.config).map(([key, value]) => ({ key, value })) })),
  };
});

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

/** 假浏览器：reload() 原地重载（URL 不变，先派发 pagehide）；assign / replace 是导航（外观切换不该走到）。 */
function browserAt(path: string) {
  const url = new URL(path, 'http://127.0.0.1:46386');
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const pagehide: Array<() => void> = [];
  const reload = vi.fn(() => pagehide.forEach((fn) => fn()));
  const assign = vi.fn();
  const replace = vi.fn();
  const location = { href: url.href, pathname: url.pathname, search: url.search, reload, assign, replace };
  vi.stubGlobal('window', {
    localStorage: local,
    sessionStorage: session,
    location,
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko)' },
    matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
    addEventListener: vi.fn((type: string, fn: () => void) => void (type === 'pagehide' && pagehide.push(fn))),
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  return { local, session, reload, assign, replace, location, pagehide };
}

async function load() {
  vi.resetModules();
  const [steps, store, panel] = await Promise.all([
    import('../src/components/onboarding/steps'),
    import('../src/store/onboarding'),
    import('../src/components/settings/AppearancePanel'),
  ]);
  return { ...steps, ...store, ...panel };
}

type Loaded = Awaited<ReturnType<typeof load>>;

/**
 * 外观步里面板的写入（= <AppearancePanel onError> 用的 createAppearanceDeps；失败记下来 = 步骤就地显示的原因），
 * 并按 OnboardingPage 的口径挂 pagehide：离开页面（重载）时记下此刻的滚动位置。
 */
function stepDeps(mod: Loaded, env: ReturnType<typeof browserAt>, scrollTop: number) {
  const failures: unknown[] = [];
  const deps = mod.createAppearanceDeps({ onPending: () => {}, onError: (error) => void failures.push(error) });
  window.addEventListener('pagehide', () => mod.rememberOnboardingScroll('appearance', scrollTop));
  expect(env.pagehide).toHaveLength(1);
  return { deps, failures };
}

const CONTEXT = { enabled: true, selectedTheme: 'glass' as const, selectedPalette: 'ocean', styleLocked: false, paletteLocked: false, busy: false };

/** 重载后的首帧：按同一 URL 挂载时落在哪一步（= OnboardingPage 里 parseStepIndex(params.get('step'))）。 */
function stepAfterReload(mod: Loaded, location: { search: string }) {
  return mod.stepAt(mod.parseStepIndex(new URLSearchParams(location.search).get(mod.STEP_QUERY)));
}

beforeEach(() => {
  api.config = { theme: 'glass', enabled: true, palette: 'ocean' };
  api.locked = new Set();
  api.puts = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('外观步点选 → 整页重载 → 仍在本步', () => {
  it('换配色（霓虹）：写配置、首帧配色缓存换成暗色方案，原地 reload；URL 不变 → 还是外观步，没算完成，滚动位置记着', async () => {
    const env = browserAt('/onboarding?step=appearance');
    const mod = await load();
    expect(stepAfterReload(mod, env.location).key).toBe('appearance');
    const { deps, failures } = stepDeps(mod, env, 480);
    await mod.choosePalette(CONTEXT, deps, 'cyber');
    expect(failures).toEqual([]);
    expect(api.puts).toEqual([{ palette: 'cyber' }]);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.assign).not.toHaveBeenCalled();
    expect(env.replace).not.toHaveBeenCalled();
    expect(env.location.search).toBe('?step=appearance');
    // 重载后的首帧：暗色方案，还是外观步，不是欢迎页
    expect(parseCachedPalette(env.local.getItem(PALETTE_CACHE_KEY))).toMatchObject({ id: 'cyber', dark: true });
    const after = stepAfterReload(mod, env.location);
    expect(after.key).toBe('appearance');
    expect(mod.completesOnboarding(after)).toBe(false);
    expect(mod.readOnboardingDone()).toBe(false);
    expect(env.local.getItem(mod.ONBOARDING_DONE_KEY)).toBeNull();
    // 引导没完成、必需项仍缺：开始页照样会拦，但向导页本身不做这个判定，重载也就不会被弹回欢迎页
    expect(mod.shouldAutoStartOnboarding({ done: mod.readOnboardingDone(), precheckLoaded: true, requiredMissing: true })).toBe(true);
    expect(mod.readOnboardingScroll('appearance')).toBe(480);
  });

  it('切风格（标准）：同样原地 reload，外观首帧缓存换成标准；从设置页重跑（?restart=1）时参数也原样保留', async () => {
    const env = browserAt('/onboarding?restart=1&step=appearance');
    const mod = await load();
    const { deps } = stepDeps(mod, env, 0);
    await mod.chooseTheme(CONTEXT, deps, 'standard');
    expect(api.puts).toEqual([{ theme: 'standard' }]);
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(env.local.getItem('cpm-harness.appearance.v1') ?? 'null')).toMatchObject({ preference: 'standard', theme: 'standard' });
    expect(env.location.search).toBe('?restart=1&step=appearance');
    expect(stepAfterReload(mod, env.location).key).toBe('appearance');
    expect(mod.readOnboardingDone()).toBe(false);
    // 在顶部点的：不记位置（重载后本来就在顶部）
    expect(mod.readOnboardingScroll('appearance')).toBeNull();
  });

  it('配置文件锁定（AppearanceNotAppliedError）：不重载（没有 pagehide、不记滚动），错误交给步骤就地显示，仍可继续往下走', async () => {
    const env = browserAt('/onboarding?step=appearance');
    const mod = await load();
    api.locked.add('palette');
    const { deps, failures } = stepDeps(mod, env, 320);
    await mod.choosePalette(CONTEXT, deps, 'mint');
    expect(env.reload).not.toHaveBeenCalled();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ name: 'AppearanceNotAppliedError', field: 'palette' });
    expect(mod.describeSaveError(failures[0], (await import('../src/i18n/messages')).getMessages('zh-CN').settings.appearance)).toBe('外观保存失败：设置没有生效，可能被配置文件锁定');
    expect(mod.readOnboardingScroll('appearance')).toBeNull();
    // 「下一步」照常：到完成页
    const next = mod.withStepQuery(env.location.search, mod.parseStepIndex('appearance') + 1);
    expect(mod.stepAt(mod.parseStepIndex(next.get(mod.STEP_QUERY))).key).toBe('finish');
  });

  it('从外观步走到完成页才写完成标记；写了之后开始页不再拦截', async () => {
    const env = browserAt('/onboarding?step=appearance');
    const mod = await load();
    mod.useOnboardingState.getState().reset();
    const next = mod.withStepQuery(env.location.search, mod.parseStepIndex(new URLSearchParams(env.location.search).get(mod.STEP_QUERY)) + 1);
    const finish = mod.stepAt(mod.parseStepIndex(next.get(mod.STEP_QUERY)));
    expect(finish.key).toBe('finish');
    // OnboardingPage：进入完成页（completesOnboarding）→ markDone()
    expect(mod.completesOnboarding(finish)).toBe(true);
    mod.useOnboardingState.getState().markDone();
    expect(env.local.getItem(mod.ONBOARDING_DONE_KEY)).toBeTruthy();
    expect(mod.readOnboardingDone()).toBe(true);
    expect(mod.shouldAutoStartOnboarding({ done: mod.readOnboardingDone(), precheckLoaded: true, requiredMissing: true })).toBe(false);
  });
});

describe('滚动记录（sessionStorage）', () => {
  it('同一步、TTL 内可重复读（页面 reload 与壳的「导航到当前地址」可能各载一次）；别的步 / 过期 / 脏值 → null 并清掉', async () => {
    const env = browserAt('/onboarding?step=appearance');
    const mod = await load();
    const t0 = 1_000_000;
    mod.rememberOnboardingScroll('appearance', 412.6, t0);
    expect(mod.readOnboardingScroll('appearance', t0 + 1000)).toBe(413);
    expect(mod.readOnboardingScroll('appearance', t0 + 2000)).toBe(413);
    expect(mod.readOnboardingScroll('appearance', t0 + mod.ONBOARDING_SCROLL_TTL_MS)).toBeNull();
    expect(env.session.getItem(mod.ONBOARDING_SCROLL_KEY)).toBeNull();
    mod.rememberOnboardingScroll('appearance', 300, t0);
    expect(mod.readOnboardingScroll('finish', t0 + 10)).toBeNull();
    expect(env.session.getItem(mod.ONBOARDING_SCROLL_KEY)).toBeNull();
    env.session.setItem(mod.ONBOARDING_SCROLL_KEY, '{oops');
    expect(mod.readOnboardingScroll('appearance')).toBeNull();
    mod.rememberOnboardingScroll('appearance', 300, t0);
    mod.rememberOnboardingScroll('appearance', 0, t0);
    expect(env.session.getItem(mod.ONBOARDING_SCROLL_KEY)).toBeNull();
    mod.rememberOnboardingScroll('appearance', 300, t0);
    mod.clearOnboardingScroll();
    expect(mod.readOnboardingScroll('appearance', t0 + 10)).toBeNull();
  });

  it('没有 sessionStorage（隐私模式等）：静默跳过', async () => {
    vi.stubGlobal('window', { localStorage: new MemoryStorage(), location: { search: '' } });
    const mod = await load();
    expect(() => mod.rememberOnboardingScroll('appearance', 200)).not.toThrow();
    expect(mod.readOnboardingScroll('appearance')).toBeNull();
  });
});

describe('重载后的首帧（服务端渲染 /onboarding?step=…）', () => {
  /** 服务端渲染时 React 对 useLayoutEffect（路由 / antd 内部）打的固定告警不算问题；其余 console.error 一律记下来断言为空。 */
  let errors: string[] = [];
  beforeEach(() => {
    errors = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(' ');
      if (!text.includes('useLayoutEffect does nothing on the server')) errors.push(text);
    });
  });
  afterEach(() => {
    expect(errors).toEqual([]);
  });
  /** React 服务端渲染对文本的转义（英文标题里有 &）。 */
  const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
  async function render(path: string) {
    vi.resetModules();
    // 接入模型步链路上的 store（settingsModal / 账户登录）在开发态模块加载时往 window 上挂调试句柄：垫一个最小 window
    vi.stubGlobal('window', { location: { search: '', origin: 'http://test.local' }, addEventListener: vi.fn(), removeEventListener: vi.fn(), matchMedia: () => ({ matches: false, addEventListener: vi.fn() }) });
    const [{ default: OnboardingPage }, { getMessages }, { useLocaleStore }] = await Promise.all([
      import('../src/pages/OnboardingPage'),
      import('../src/i18n/messages'),
      import('../src/i18n/locale'),
    ]);
    // 接入模型分岔要有账户提供方才出现（ext/account）。resetModules 之后注册表是新的一份，所以在这里换上假提供方：
    // 这样「装了提供方」这条分岔在公开发行与内部发行里都按同一套步骤走（自带提供方的那套由它自己的用例覆盖）。
    const [{ registerAccountProvider }, { fakeAccountProvider }] = await Promise.all([import('../src/ext/account/registry'), import('./helpers/fakeAccount')]);
    registerAccountProvider(fakeAccountProvider());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <OnboardingPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // 服务端渲染取 store 初始快照：文案按初始语言
    return { html, m: getMessages(useLocaleStore.getInitialState().locale) };
  }
  const current = (html: string): string | undefined => /<button[^>]*aria-current="step"[^>]*data-step="([a-z]+)"/.exec(html)?.[1];

  it('?step=appearance → 外观步（面板 + 两个按钮）、步骤栏当前项是外观、步数「第 5 步 / 共 6 步」（账户提供方可用、走登录分岔：没有语音 / 任务模型两步）', async () => {
    const { html, m } = await render('/onboarding?step=appearance');
    expect(html).toContain('data-step="appearance"');
    expect(current(html)).toBe('appearance');
    expect(html).toContain('cpm-onboarding-appearance-step');
    expect(html).toContain('cpm-palette-grid');
    // 真面板（设置页同一个）：新用户缺省 液态玻璃 + 海盐蓝
    expect(html).toMatch(/aria-checked="true"[^>]*data-value="glass"/);
    expect(html).toMatch(/aria-checked="true"[^>]*data-palette="ocean"/);
    expect(html).toContain(esc(m.onboarding.steps.appearance.title));
    expect(html).toContain(esc(m.onboarding.shell.progress(5, 6)));
    expect(html).toContain(`<span>${esc(m.common.next)}</span>`);
    expect(html).not.toContain('cpm-onboarding-welcome');
  });

  it('旧链接 ?step=6 落在外观步；?step=finish 是完成页；认不出的回欢迎页', async () => {
    expect(current((await render('/onboarding?step=6')).html)).toBe('appearance');
    const finish = await render('/onboarding?step=finish&restart=1');
    expect(current(finish.html)).toBe('finish');
    expect(finish.html).toContain('cpm-onboarding-finish');
    const bogus = await render('/onboarding?step=colors');
    expect(current(bogus.html)).toBe('welcome');
    expect(bogus.html).toContain('cpm-onboarding-welcome');
  });
});
