/**
 * 功能页设置抽屉的内容（components/settings/feature/FeatureSettingsBody）静态渲染——antd Drawer 在服务端渲染里不出内容，所以测 body 这一层：
 * - 按 feature 渲染对应的配置面组（注册表里有的，契约顺序），别的面不出；一个都没有 → 空态；
 * - 有落点时：常用档字段把 focus 交给 NamespaceGroupPane（包一层记下 props，里面照常渲染真组件），高级档字段不交（改开二级弹窗）；
 * - 右侧解释面板兜底 = 抽屉标题 + 一句说明（窄屏那句说明也在左栏顶部）；英文界面抽屉自己的字不串中文；
 * - 二级「高级设置」宿主：设置弹窗没开时挂一个，开着时不挂第二个（宿主换成标记）；
 * - 关抽屉收拾共享状态（releaseSettingsChrome）：清解释面板条目与兜底、关二级弹窗；设置弹窗开着时不动。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop };
});

vi.mock('../src/components/settings/modal/NamespaceGroupPane', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/settings/modal/NamespaceGroupPane')>();
  return {
    ...actual,
    NamespaceGroupPane: (props: Parameters<typeof actual.NamespaceGroupPane>[0]) => (
      <div data-pane-groups={props.groups.map((group) => group.namespace).join(',')} data-pane-focus={props.focus !== undefined ? `${props.focus.namespace}:${props.focus.field}` : ''}>
        <actual.NamespaceGroupPane {...props} />
      </div>
    ),
  };
});

vi.mock('../src/components/settings/compact', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/settings/compact')>()),
  AdvancedSettingsHost: () => <div data-advanced-host="" />,
}));

import { FeatureSettingsBody, releaseSettingsChrome } from '../src/components/settings/feature';
import type { FeatureSettingsFocus } from '../src/components/settings/feature';
import type { SettingsFeature } from '../src/components/settings/pageHomes';
import { useLocaleStore } from '../src/i18n/locale';
import { en } from '../src/i18n/messages/en';
import { zhCN } from '../src/i18n/messages/zh-CN';
import { useAdvancedSettings } from '../src/store/advancedSettings';
import { useSettingsHelp } from '../src/store/settingsHelp';
import { useSettingsModal } from '../src/store/settingsModal';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

function field(key: string, tier: 'common' | 'advanced', value: unknown = 1): ConfigFieldDescriptor {
  return { key, kind: typeof value === 'boolean' ? 'boolean' : 'number', defaultValue: value, value, source: 'default', uiHint: { label: `${key} 名`, help: `${key} 说明`, tier } } as ConfigFieldDescriptor;
}

function descriptor(namespace: string, fields: ConfigFieldDescriptor[]): ConfigNamespaceDescriptor {
  return { namespace, label: `${namespace} 面`, description: `${namespace} 描述`, version: 1, fields };
}

const ALL: ConfigNamespaceDescriptor[] = [
  descriptor('memory', [field('l1TokenBudget', 'common', 400), field('distillSkipTrivial', 'common', true)]),
  descriptor('foreground-memory', [field('windowMs', 'common', 300_000), field('timeoutMs', 'advanced', 30_000)]),
  descriptor('perception', [field('kwsEnabled', 'common', true), field('faceHitThreshold', 'advanced', 0.45)]),
  descriptor('brain-tools', [field('readWebTimeoutMs', 'common', 15_000), field('webSearchEnabled', 'common', true)]),
  descriptor('agent-runner', [field('maxConcurrent', 'common', 2)]),
  descriptor('tool-registry', [field('autoApprove', 'common', false)]),
  descriptor('brain', [field('maxRounds', 'common', 100)]),
];

function render(feature: SettingsFeature, options: { focus?: FeatureSettingsFocus; registry?: ConfigNamespaceDescriptor[]; title?: string; description?: string } = {}): string {
  const registry = options.registry ?? ALL;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'registry'], registry);
  for (const entry of registry) client.setQueryData(['config', entry.namespace], entry);
  const page = zhCN.pageSettings.pages[feature];
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <FeatureSettingsBody feature={feature} title={options.title ?? page.title} description={options.description ?? page.description} {...(options.focus !== undefined ? { focus: options.focus } : {})} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 渲染出来的配置面组（真 NamespaceGroup 的 section）。 */
function groupsOf(html: string): string[] {
  return [...html.matchAll(/<section class="cpm-settings-group" data-namespace="([^"]+)"/g)].map((match) => match[1] ?? '');
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useSettingsModal, { open: false });
});

afterEach(() => {
  useSettingsHelp.setState({ entry: null, fallback: null });
  useAdvancedSettings.setState({ target: null });
});

describe('FeatureSettingsBody · 分组', () => {
  it('按 feature 渲染对应的配置面组（契约顺序），别的面不出', () => {
    expect(groupsOf(render('memory'))).toEqual(['memory', 'foreground-memory']);
    expect(groupsOf(render('capabilities'))).toEqual(['brain-tools', 'agent-runner', 'tool-registry']);
    const automation = render('automation');
    expect(groupsOf(automation)).toEqual(['perception']);
    expect(automation).toContain('data-pane-groups="perception"');
    expect(automation).not.toContain('data-namespace="brain"');
  });

  it('组标题行 +「高级设置（N）」+ 常用档紧凑行与设置弹窗同一套；归能力页管的工具开关不在行里', () => {
    const html = render('capabilities');
    expect(html).toContain('data-key="group:brain-tools"');
    expect(html).toContain('data-key="readWebTimeoutMs"');
    expect(html).not.toContain('data-key="webSearchEnabled"');
    expect(html).toContain('data-key="group:agent-runner"');
  });

  it('一个本页的面都不在注册表里 → 空态', () => {
    const html = render('canvas', { registry: ALL.filter((entry) => entry.namespace !== 'canvas') });
    expect(html).toContain(zhCN.pageSettings.empty);
    expect(html).not.toContain('cpm-settings-groups');
  });
});

describe('FeatureSettingsBody · 落点', () => {
  it('常用档字段：focus 交给 NamespaceGroupPane（对应组）', () => {
    expect(render('memory', { focus: { namespace: 'memory', field: 'l1TokenBudget' } })).toContain('data-pane-focus="memory:l1TokenBudget"');
    expect(render('memory', { focus: { namespace: 'foreground-memory', field: 'windowMs' } })).toContain('data-pane-focus="foreground-memory:windowMs"');
  });

  it('高级档字段 / 只给面：不交给行（高级档改开二级弹窗，只给面滚到该组）', () => {
    expect(render('memory', { focus: { namespace: 'foreground-memory', field: 'timeoutMs' } })).toContain('data-pane-focus=""');
    expect(render('automation', { focus: { namespace: 'perception' } })).toContain('data-pane-focus=""');
  });
});

describe('FeatureSettingsBody · 解释面板与外壳', () => {
  it('解释面板兜底 = 抽屉标题 + 一句说明；左栏顶部也有那句说明（窄屏显示）', () => {
    const html = render('memory');
    const page = zhCN.pageSettings.pages.memory;
    expect(html).toContain('data-mode="fallback"');
    expect(html).toContain(`<h3 class="cpm-settings-help-title">${page.title}</h3>`);
    expect(html).toContain(`<p class="cpm-settings-help-text">${page.description}</p>`);
    expect(html).toContain(`<p class="cpm-feature-settings-intro">${page.description}</p>`);
    expect(html).toContain('data-feature="memory"');
  });

  it('英文界面：抽屉自己的字（兜底标题 / 说明 / 空态）不串中文', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = render('canvas', { registry: [], title: en.pageSettings.pages.canvas.title, description: en.pageSettings.pages.canvas.description });
    expect(html).toContain(en.pageSettings.pages.canvas.title);
    expect(html).toContain(en.pageSettings.empty);
    expect(html).not.toMatch(/[一-鿿]/);
  });

  it('设置弹窗没开：抽屉自挂二级弹窗宿主；开着：不挂第二个', () => {
    expect(render('canvas')).toContain('data-advanced-host');
    seedStore(useSettingsModal, { open: true });
    expect(render('canvas')).not.toContain('data-advanced-host');
  });

  it('关抽屉收拾共享状态：清解释面板条目与兜底、关二级弹窗；设置弹窗开着时不动', () => {
    const seedShared = (): void => {
      useSettingsHelp.setState({ entry: { title: '悬停中' }, fallback: { title: '兜底' } });
      useAdvancedSettings.getState().open('perception', { focusField: 'faceHitThreshold' });
    };
    seedShared();
    useSettingsModal.setState({ open: true });
    releaseSettingsChrome();
    expect(useSettingsHelp.getState().entry).toEqual({ title: '悬停中' });
    expect(useAdvancedSettings.getState().target?.namespace).toBe('perception');
    useSettingsModal.setState({ open: false });
    releaseSettingsChrome();
    expect(useSettingsHelp.getState()).toMatchObject({ entry: null, fallback: null });
    expect(useAdvancedSettings.getState().target).toBeNull();
  });
});
