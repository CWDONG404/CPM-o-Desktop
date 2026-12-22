/**
 * 设置 › 关于与更新（IA 1015 · 08-09）：「重新运行安装引导」一行在版本卡正下方（更新卡之前），不再沉在页面最底部；
 * 10-16（08-09「更新信息和开发信息分开」）：构建信息（提交 / 构建时间 / Node / 渠道 / 平台）搬到「开发者 › 构建信息」、
 * 数据目录 / 配置文件 / 导出配置搬到「数据与隐私」，关于页里都不再出现；应用信息读失败时这一行跟在报错后面照样可点。
 * 本仓库前端测试不带 DOM 环境：静态渲染 + MemoryRouter + QueryClientProvider（应用信息预先 setQueryData）。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

// 关于页依赖链上的桌面桥 / store 载入时会碰 window：载入前摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', origin: 'http://test.local', search: '' },
  };
});

import { APP_INFO_QUERY_KEY, type AppInfo } from '../src/api/app';
import { AboutPane, RERUN_GUIDE_KEY } from '../src/components/settings/modal/panes/AboutPane';
import type { SettingsSection } from '../src/components/settings/settingsSections';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const SECTION: SettingsSection = { key: 'about', namespaces: [], label: zh.settings.sections.about.label, description: '', available: [] };
const INFO: AppInfo = {
  product: 'CPM-o Desktop',
  version: '0.2.32',
  commit: 'b8e58dd',
  builtAt: '2026-10-15T08:00:00.000Z',
  channel: 'source',
  desktop: false,
  platform: 'darwin',
  arch: 'arm64',
  node: 'v22.0.0',
  home: '/Users/me',
  dataDir: '/Users/me/.cpm-harness',
  configFile: '/Users/me/.cpm-harness/config.json',
  configFileExists: false,
  logFile: null,
  appPath: null,
  updateBase: 'https://example.invalid/',
  homepageUrl: 'https://example.invalid/home',
  userGuideUrl: 'https://example.invalid/guide',
  canAutoInstall: false,
};

/** info = 应用信息；Error = 读失败（缓存里摆一条 error 态的查询）。 */
function render(info: AppInfo | Error): string {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  // retryOnMount: false——否则挂载时按「要重拉」把 error 态的查询乐观地当成加载中
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  if (info instanceof Error) {
    client.getQueryCache().build(client, { queryKey: APP_INFO_QUERY_KEY }).setState({ status: 'error', error: info, fetchStatus: 'idle', errorUpdateCount: 1, errorUpdatedAt: 1 });
  } else {
    client.setQueryData(APP_INFO_QUERY_KEY, info);
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AboutPane section={SECTION} sections={[SECTION]} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('关于与更新：重新运行安装引导的位置', () => {
  it('在版本卡之后、更新卡之前；构建信息与数据路径不在关于页（分别去了开发者 / 数据与隐私）', () => {
    const html = render(INFO);
    const rerun = html.indexOf(`data-key="${RERUN_GUIDE_KEY}"`);
    expect(rerun).toBeGreaterThan(-1);
    expect(html.indexOf(zh.about.version.title)).toBeGreaterThan(-1);
    expect(html.indexOf(zh.about.version.title)).toBeLessThan(rerun);
    expect(html.indexOf('0.2.32')).toBeLessThan(rerun);
    expect(rerun).toBeLessThan(html.indexOf(zh.about.update.title));
    expect(html).toContain(zh.settings.modal.about.rerunGuide);
    // 构建信息（提交 / 构建时间 / Node）与路径（数据目录 / 配置文件 / 导出）都搬走了
    for (const label of [zh.about.version.commit, zh.about.version.builtAt]) expect(html).not.toContain(`>${label}<`);
    for (const value of ['b8e58dd', 'v22.0.0', '/Users/me/.cpm-harness', zh.about.locations.title, zh.about.locations.exportConfig]) expect(html).not.toContain(value);
    // 帮助链接（产品首页 / 使用文档）留在版本卡
    expect(html).toContain(zh.about.version.productHome);
    // 行内不写说明（说明进右侧解释面板）
    expect(html).not.toContain(zh.settings.modal.about.rerunGuideHint);
  });

  it('产品链接由服务端给：有地址才渲染（不内置兜底地址）——homepageUrl / userGuideUrl 空串时整行帮助链接不出', () => {
    const both = render(INFO);
    expect(both).toContain(`href="${INFO.homepageUrl!}"`);
    expect(both).toContain(`href="${INFO.userGuideUrl!}"`);
    // 只配了首页：使用文档那条不渲染
    const homeOnly = render({ ...INFO, userGuideUrl: '' });
    expect(homeOnly).toContain(zh.about.version.productHome);
    expect(homeOnly).not.toContain(zh.about.version.userGuide);
    // 两个都没配：连「帮助」这一行都不出（不留空壳、不渲染死链）
    const none = render({ ...INFO, homepageUrl: '', userGuideUrl: '' });
    expect(none).not.toContain(zh.about.version.productHome);
    expect(none).not.toContain(zh.about.version.userGuide);
    expect(none).not.toContain(zh.about.version.help);
    // 老后端没有这两个字段（undefined）时同样不渲染
    const legacy = render({ ...INFO, homepageUrl: undefined, userGuideUrl: undefined });
    expect(legacy).not.toContain(zh.about.version.productHome);
    expect(legacy).toContain(zh.about.version.title);
  });

  it('服务端注入了地址就用注入的：前端不内置任何兜底地址，公开缺省只在服务端的取值链路末端回落', () => {
    // 这条守的是「内部构建被静默导去公开仓」那种退化：缺省（开源发行的公开仓 Releases 页，只有产品首页
    // 这一条——使用文档走随包分发的本地文件，没有 URL 缺省）住在 packages/admin-server 的
    // PUBLIC_PRODUCT_LINKS，只在没注入时回落；界面永远只渲染服务端给的值。
    const html = render({ ...INFO, homepageUrl: 'https://intranet.example.invalid/product', userGuideUrl: 'https://intranet.example.invalid/guide' });
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toContain('https://intranet.example.invalid/product');
    expect(hrefs).toContain('https://intranet.example.invalid/guide');
    for (const href of hrefs) expect(href).not.toContain('github.com');
    expect(html).not.toContain('github.com');
  });

  it('更新源由服务端给：updateBase 空串时不出「检查更新」，改说一句为什么', () => {
    const configured = render(INFO);
    expect(configured).toContain(zh.about.update.check);
    expect(configured).not.toContain(zh.about.update.noSource);
    const none = render({ ...INFO, updateBase: '' });
    expect(none).not.toContain(zh.about.update.check);
    expect(none).toContain(zh.about.update.noSource);
    // 更新卡本身还在（只是没有检查入口）
    expect(none).toContain(zh.about.update.title);
  });

  it('应用信息读失败：报错之后照样给出「重新运行安装引导」', () => {
    const html = render(new Error('HTTP 502'));
    const rerun = html.indexOf(`data-key="${RERUN_GUIDE_KEY}"`);
    expect(rerun).toBeGreaterThan(-1);
    expect(html.indexOf(zh.about.loadTitle)).toBeGreaterThan(-1);
    expect(html.indexOf(zh.about.loadTitle)).toBeLessThan(rerun);
    expect(html).not.toContain(zh.about.update.title);
  });
});
