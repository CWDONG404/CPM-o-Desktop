/**
 * 设置「模型与端点」顶部就绪清单（X1 / 08-01）：保持一行摘要，「展开」= 关设置弹窗 + 打开就绪中心；「运行引导」照旧。
 * SetupChecklist 的 onExpand：给了就固定收成一行、点「展开」调它；不给时（引导收尾页 / 就地展开）行为不变。
 * 本仓前端测试没有 DOM：整组件静态渲染看标记，hook 组件在探针里当函数调拿元素树点按钮。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  g.window ??= {
    localStorage,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { ModelsPane } from '../src/components/settings/modal/panes/ModelsPane';
import type { SettingsSection } from '../src/components/settings/settingsSections';
import { SetupChecklist } from '../src/components/setup/SetupChecklist';
import { deriveSetupSummary } from '../src/components/setup/setupModel';
import { PRECHECK_QUERY_KEY } from '../src/hooks/useSetupChecklist';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useReadiness } from '../src/store/readiness';
import { useSettingsModal } from '../src/store/settingsModal';
import type { HealthPrecheckItem } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const ITEMS: HealthPrecheckItem[] = [
  { key: 'o5-adapter', label: 'o5', status: 'ok', detail: '已配置' },
  { key: 'brain', label: 'brain', status: 'fail', detail: '缺 API Key', action: { label: '去填 Key', href: '/settings?ns=brain&field=apiKey' } },
  { key: 'asr', label: 'asr', status: 'ok', detail: '本机转写已就绪' },
];
const SECTION: SettingsSection = { key: 'models', namespaces: ['o5-adapter', 'brain', 'asr', 'search'], label: '模型与端点', description: '', available: [] };

function find(node: ReactNode, match: (element: ReactElement) => boolean): ReactElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, match);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (match(node)) return node;
  return find((node.props as { children?: ReactNode }).children, match);
}

function renderWith(node: ReactNode, items: HealthPrecheckItem[] = ITEMS): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(PRECHECK_QUERY_KEY, { items });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

afterEach(() => {
  seedStore(useReadiness, { open: false });
  useSettingsModal.setState({ open: false, target: null });
});

describe('SetupChecklist onExpand', () => {
  const summary = deriveSetupSummary(ITEMS, zh.setup);

  it('给了 onExpand：固定一行摘要（没有行），头部有「展开」与「运行引导」；点「展开」调它', () => {
    const html = renderWith(<SetupChecklist summary={summary} variant="card" dense onRunGuide={() => undefined} onExpand={() => undefined} />);
    expect(html).toContain('data-collapsed="1"');
    expect(html).not.toContain('cpm-setup-row');
    expect(html).toContain(`>${zh.setup.checklist.expand}</a>`);
    expect(html).toContain(zh.setup.checklist.runGuide);
    expect(html).toContain('还不能开始：任务模型未就绪');

    const onExpand = vi.fn();
    let tree: ReactElement | undefined;
    function Probe(): null {
      tree = SetupChecklist({ summary, variant: 'card', onExpand }) as ReactElement;
      return null;
    }
    renderWith(<Probe />);
    const expand = find(tree, (element) => element.type === 'a') as ReactElement<{ onClick: () => void }> | undefined;
    expand!.props.onClick();
    expect(onExpand).toHaveBeenCalledTimes(1);
  });

  it('不给 onExpand：有事要处理时就地展开出行（其它页面用法不变）；collapsible=false 不出「展开 / 收起」', () => {
    const html = renderWith(<SetupChecklist summary={summary} variant="card" />);
    expect(html).toContain('data-collapsed="0"');
    expect(html).toContain('cpm-setup-row');
    expect(html).toContain(`>${zh.setup.checklist.collapse}</a>`);
    const finish = renderWith(<SetupChecklist summary={summary} variant="card" collapsible={false} />);
    expect(finish).toContain('cpm-setup-row');
    expect(finish).not.toContain(`>${zh.setup.checklist.expand}</a>`);
    expect(finish).not.toContain(`>${zh.setup.checklist.collapse}</a>`);
  });
});

describe('ModelsPane 顶部就绪清单', () => {
  it('一行摘要（不就地展开）+「展开」+「运行引导」', () => {
    const html = renderWith(<ModelsPane section={SECTION} sections={[SECTION]} />);
    expect(html).toContain('data-anchor="checklist"');
    expect(html).toContain('data-collapsed="1"');
    expect(html).not.toContain('cpm-setup-row');
    expect(html).toContain(`>${zh.setup.checklist.expand}</a>`);
    expect(html).toContain(zh.setup.checklist.runGuide);
  });

  it('「展开」= 关设置弹窗 + 打开就绪中心（一次只开一层）', () => {
    let tree: ReactElement | undefined;
    function Probe(): null {
      tree = ModelsPane({ section: SECTION, sections: [SECTION] }) as ReactElement;
      return null;
    }
    renderWith(<Probe />);
    const checklist = find(tree, (element) => element.type === SetupChecklist) as ReactElement<{ onExpand?: () => void; onRunGuide?: () => void }> | undefined;
    expect(checklist?.props.onRunGuide).toBeTypeOf('function');
    useSettingsModal.setState({ open: true });
    seedStore(useReadiness, { open: false });
    checklist!.props.onExpand!();
    expect(useSettingsModal.getState().open).toBe(false);
    expect(useReadiness.getState().open).toBe(true);
  });

  it('全部就绪且没有待处理：不出清单行（入口在侧栏状态点）', () => {
    const html = renderWith(<ModelsPane section={SECTION} sections={[SECTION]} />, ITEMS.map((item) => ({ ...item, status: 'ok' as const })).concat([
      { key: 'embedding', label: 'embedding', status: 'ok', detail: '' },
      { key: 'perception-kws', label: 'kws', status: 'ok', detail: '' },
      { key: 'executor', label: 'executor', status: 'ok', detail: '' },
    ]));
    expect(html).not.toContain('data-anchor="checklist"');
  });
});
