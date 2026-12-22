/**
 * 记忆 / 自动化 / 画布三页接入「设置」抽屉（能力页在 capabilities-page.test.tsx）：
 * - 页头有「设置」按钮（齿轮）；地址带 ?settings= 进页时抽屉打开并拿到落点（按钮 aria-expanded=true），不带时关着；
 * - 页内原先指向设置弹窗的链接改为打开本页抽屉并定位：记忆页「调预算」「压缩设置」、自动化页「唤醒与人脸」页签的阈值链接；
 * - 自动化页 tab 与 ?tab= 双向同步：带 ?tab=perception 进页落「唤醒与人脸」，切页签只改 tab、保留其它参数；
 * - 页面主数据读不到时页头「设置」与抽屉照样在（参数迁到这里后，接口坏了也得能改）；页内位置文字随语言。
 * 抽屉本体按对外接口 mock 成一个标记（antd Drawer 静态渲染不出内容；内容另有 feature-settings-drawer.test.tsx）。
 */
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

vi.mock('../src/components/settings/feature/FeatureSettingsDrawer', () => ({
  FeatureSettingsDrawer: (props: { feature: string; open: boolean; focus?: { namespace: string; field?: string }; title: string }) => (
    <div data-feature-drawer={props.feature} data-open={String(props.open)} data-focus-ns={props.focus?.namespace ?? ''} data-focus-field={props.focus?.field ?? ''} data-title={props.title} />
  ),
  releaseSettingsChrome: () => undefined,
}));

import MemoryPage from '../src/pages/MemoryPage';
import RulesPage, { rulesTabOf, rulesTabSearch } from '../src/pages/RulesPage';
import CanvasTemplatesPage from '../src/pages/CanvasTemplatesPage';
import { useLocaleStore } from '../src/i18n/locale';
import { en } from '../src/i18n/messages/en';
import { zhCN } from '../src/i18n/messages/zh-CN';
import { seedStore } from './helpers/ssrStore';

/** 把某查询摆成「已失败」（静态渲染不发请求，只能直接写缓存状态；关掉 retryOnMount，免得乐观结果又回到加载中）。 */
function seedError(client: QueryClient, queryKey: readonly unknown[]): void {
  client.setQueryDefaults(queryKey, { retryOnMount: false });
  client.getQueryCache().build(client, { queryKey }).setState({ status: 'error', error: new Error('HTTP 503'), fetchStatus: 'idle' });
}

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;');

function render(entry: string, node: React.ReactElement, seed: (client: QueryClient) => void = () => undefined): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 页面交给设置抽屉（mock 标记）的 open / focus。 */
function drawerOf(html: string, feature: string): { open: string; ns: string; field: string; title: string } | undefined {
  const match = new RegExp(`data-feature-drawer="${feature}" data-open="(\\w+)" data-focus-ns="([^"]*)" data-focus-field="([^"]*)" data-title="([^"]*)"`).exec(html);
  return match === null ? undefined : { open: match[1] ?? '', ns: match[2] ?? '', field: match[3] ?? '', title: match[4] ?? '' };
}

/** 页头「设置」按钮的开始标签。 */
function buttonOf(html: string, feature: string): string {
  return new RegExp(`<button[^>]*data-feature-settings-button="${feature}"[^>]*>`).exec(html)?.[0] ?? '';
}

/** 某配置面「去配置」链接的 href（FeatureSettingsLink 的 data-settings-ns）。 */
function settingsLinks(html: string, namespace: string): string[] {
  return [...html.matchAll(new RegExp(`<a[^>]*data-settings-ns="${namespace}"[^>]*>`, 'g'))].map((match) => /href="([^"]*)"/.exec(match[0])?.[1]?.replace(/&amp;/g, '&') ?? '');
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('记忆页 · 设置抽屉', () => {
  const seed = (client: QueryClient): void => {
    client.setQueryData(['memory'], { l1: [], l2: [], indexHealth: { namespace: 'default', l2Total: 0, ftsRows: 0, vecRows: 0, vectorEnabled: true, segmenterEnabled: true }, foreground: [] });
    client.setQueryData(['config', 'memory'], { namespace: 'memory', label: '记忆中心', version: 1, fields: [] });
  };

  it('不带参数：抽屉关着；页头「设置」按钮（齿轮）', () => {
    const html = render('/memory', <MemoryPage />, seed);
    expect(drawerOf(html, 'memory')).toEqual({ open: 'false', ns: '', field: '', title: zhCN.pageSettings.pages.memory.title });
    const button = buttonOf(html, 'memory');
    expect(button).toContain('aria-expanded="false"');
    expect(button).toContain('aria-haspopup="dialog"');
    expect(html).toContain('data-icon="setting"');
  });

  it('带 ?settings= 进页：抽屉打开并落到字段；页内链接叠加参数打开本页抽屉', () => {
    const html = render('/memory?settings=memory&settingsField=l1TokenBudget', <MemoryPage />, seed);
    expect(drawerOf(html, 'memory')).toMatchObject({ open: 'true', ns: 'memory', field: 'l1TokenBudget' });
    expect(buttonOf(html, 'memory')).toContain('aria-expanded="true"');
    expect(settingsLinks(html, 'memory')).toEqual(['/memory?settings=memory&settingsField=l1TokenBudget']);
    expect(settingsLinks(html, 'foreground-memory')).toEqual(['/memory?settings=foreground-memory']);
    expect(html).not.toContain('/settings?ns=memory');
    expect(html).not.toContain('/settings?ns=foreground-memory');
  });

  it('记忆接口读不到：页头「设置」与抽屉照样在，加载失败如实报', () => {
    const html = render('/memory?settings=memory', <MemoryPage />, (client) => seedError(client, ['memory']));
    expect(html).toContain('加载失败');
    expect(buttonOf(html, 'memory')).toContain('aria-expanded="true"');
    expect(drawerOf(html, 'memory')).toMatchObject({ open: 'true', ns: 'memory' });
  });
});

describe('自动化页 · 设置抽屉 + ?tab= 同步', () => {
  const seed = (client: QueryClient): void => {
    client.setQueryData(['rules'], []);
    client.setQueryData(['rule-hits'], []);
    const engine = { enabled: true, modelsPresent: true, missingModels: [], running: true };
    client.setQueryData(['perception-status'], { kws: engine, face: engine, galleryCount: 2 });
    client.setQueryData(['perception-persons'], []);
  };

  it('?tab= ↔ 页签：缺省 / 不认识 = 规则；切页签只改 tab，其它参数保留，默认页签不写参数', () => {
    expect(rulesTabOf('')).toBe('rules');
    expect(rulesTabOf('?tab=perception&settings=perception')).toBe('perception');
    expect(rulesTabOf('?tab=nope')).toBe('rules');
    expect(rulesTabSearch('?settings=rule-gate', 'hits')).toBe('?settings=rule-gate&tab=hits');
    expect(rulesTabSearch('?tab=hits', 'rules')).toBe('');
    expect(rulesTabSearch('?tab=hits&settings=perception', 'perception')).toBe('?tab=perception&settings=perception');
  });

  it('带 ?tab=perception&settings=perception 进页：落「唤醒与人脸」页签，抽屉打开落 perception；阈值链接与唤醒词「修改」都打开本页抽屉', () => {
    const html = render('/automation?tab=perception&settings=perception', <RulesPage />, seed);
    expect(html).toMatch(/ant-tabs-tab-active[^>]*>(?:<[^>]+>)*唤醒与人脸</);
    expect(html).not.toMatch(/ant-tabs-tab-active[^>]*>(?:<[^>]+>)*规则</);
    expect(drawerOf(html, 'automation')).toMatchObject({ open: 'true', ns: 'perception', field: '' });
    expect(buttonOf(html, 'automation')).toContain('aria-expanded="true"');
    // 唤醒词行「修改」落 perception.keywords 字段；人脸库一行的阈值链接落整个 perception 组——都在本页抽屉里，不跳设置页
    expect(settingsLinks(html, 'perception')).toEqual(['/automation?tab=perception&settings=perception&settingsField=keywords', '/automation?tab=perception&settings=perception']);
    expect(html).toContain(zhCN.pageSettings.where.perception);
    expect(html).not.toContain('/settings?ns=perception');
  });

  it('规则接口读不到：只「规则」页签报加载失败，其余页签与「设置」照常', () => {
    const html = render('/automation?settings=rule-gate', <RulesPage />, (client) => {
      seedError(client, ['rules']);
      client.setQueryData(['rule-hits'], []);
    });
    expect(html).toContain('加载失败');
    for (const label of ['规则', '唤醒与人脸', '命中记录']) expect(html).toContain(`>${label}<`);
    expect(drawerOf(html, 'automation')).toMatchObject({ open: 'true', ns: 'rule-gate' });
  });

  it('英文界面：阈值链接的位置文字随语言（其余页面文字本轮不动）', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = render('/automation?tab=perception', <RulesPage />, seed);
    expect(html).toContain(escapeHtml(en.pageSettings.where.perception));
    expect(buttonOf(html, 'automation')).not.toBe('');
    expect(html).toContain(`>${en.pageSettings.button}<`);
  });

  it('不带参数：落「规则」页签，抽屉关着；设置按钮在「新建规则」前', () => {
    const html = render('/automation', <RulesPage />, seed);
    expect(html).toMatch(/ant-tabs-tab-active[^>]*>(?:<[^>]+>)*规则</);
    expect(drawerOf(html, 'automation')).toMatchObject({ open: 'false' });
    expect(html.indexOf('data-feature-settings-button="automation"')).toBeLessThan(html.indexOf('新建规则'));
  });
});

describe('画布页 · 设置抽屉', () => {
  it('带 ?settings=canvas 进页：抽屉打开；不带时关着', () => {
    const open = render('/canvases?settings=canvas', <CanvasTemplatesPage />);
    expect(drawerOf(open, 'canvas')).toEqual({ open: 'true', ns: 'canvas', field: '', title: zhCN.pageSettings.pages.canvas.title });
    expect(buttonOf(open, 'canvas')).toContain('aria-expanded="true"');
    expect(drawerOf(render('/canvases', <CanvasTemplatesPage />), 'canvas')).toMatchObject({ open: 'false' });
  });
});
