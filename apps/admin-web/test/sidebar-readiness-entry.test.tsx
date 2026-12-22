/**
 * 侧栏底部就绪状态点 = 全局唯一的就绪入口（X1）：
 * - SidebarStatusView：收起态圆点 / 展开态一行都可点（展开态 Enter / 空格同样），点了调 onOpen；告警挂 is-warn；
 * - SidebarStatus 接线：两态的 onOpen 都是 openReadiness——打开就绪中心，不再打开设置弹窗；
 *   一句话来自 useReadinessIndicator（语音链路 + 体检必需项）：空闲时必需项没就绪 →「还不能开始：…未就绪」；
 * - 就绪中心抽屉挂在 SidebarNav 里一次（展开 / 收起两态都在），关着时不出任何标记。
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

import { ReadinessDrawer } from '../src/components/readiness/ReadinessDrawer';
import { SidebarNav, SidebarStatus, SidebarStatusView } from '../src/components/sidebar/SidebarNav';
import { PRECHECK_QUERY_KEY } from '../src/hooks/useSetupChecklist';
import { FAKE_ACCOUNT_WORDS, useFakeAccount } from './helpers/fakeAccount';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { AppShell } from '../src/layout/AppShell';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useReadiness } from '../src/store/readiness';
import { useSettingsModal } from '../src/store/settingsModal';
import { useUiLayout } from '../src/store/uiLayout';
import type { HealthPrecheckItem } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const ENDPOINT = 'wss://model.invalid/v1/realtime';
const BRAIN_MISSING: HealthPrecheckItem[] = [
  { key: 'o5-adapter', label: 'o5', status: 'ok', detail: '已配置' },
  { key: 'brain', label: 'brain', status: 'fail', detail: '缺 API Key' },
];

function client(items?: HealthPrecheckItem[]): QueryClient {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false, staleTime: Number.POSITIVE_INFINITY } } });
  queryClient.setQueryData(['sessions', 200, 'exclude'], []);
  queryClient.setQueryData(['session-groups'], []);
  queryClient.setQueryData(['tasks'], []);
  queryClient.setQueryData(['config', 'o5-adapter'], { namespace: 'o5-adapter', label: '语音模型', fields: [{ key: 'backendWsUrl', value: ENDPOINT }] });
  if (items !== undefined) queryClient.setQueryData(PRECHECK_QUERY_KEY, { items });
  return queryClient;
}

function renderWith(node: ReactNode, items?: HealthPrecheckItem[]): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client(items)}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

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

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null, followed: null, delegations: [] } as Partial<InteractionSessionState>);
  seedStore(useUiLayout, { sidebarCollapsed: false, sidebarCollapsedGroups: [] });
  seedStore(useReadiness, { open: false });
  seedStore(useSettingsModal, { open: false, target: null, serial: 0 });
});

afterEach(() => {
  seedStore(useReadiness, { open: false });
});

describe('SidebarStatusView（纯视图）', () => {
  const indicator = { tone: 'warn' as const, text: '还不能开始：任务模型未就绪' };
  const hint = zh.readiness.entry.open;

  it('收起态圆点 / 展开态一行都可点，点了调 onOpen（展开态 Enter / 空格同样）；告警挂 is-warn', () => {
    const onOpen = vi.fn();
    const rail = SidebarStatusView({ collapsed: true, indicator, hint, onOpen });
    const button = find(rail, (element) => element.type === 'button') as ReactElement<{ onClick: () => void; className: string }> | undefined;
    expect(button?.props.className).toBe('cpm-side-rail-status is-warn');
    button!.props.onClick();
    const row = SidebarStatusView({ collapsed: false, indicator, hint, onOpen }) as ReactElement<{
      role: string;
      onClick: () => void;
      onKeyDown: (event: { key: string; preventDefault: () => void }) => void;
    }>;
    expect(row.props.role).toBe('button');
    row.props.onClick();
    row.props.onKeyDown({ key: 'Enter', preventDefault: () => undefined });
    row.props.onKeyDown({ key: ' ', preventDefault: () => undefined });
    row.props.onKeyDown({ key: 'a', preventDefault: () => undefined });
    expect(onOpen).toHaveBeenCalledTimes(4);
    const html = renderToStaticMarkup(<SidebarStatusView collapsed={false} indicator={indicator} hint={hint} onOpen={onOpen} />);
    expect(html).toContain('role="button"');
    expect(html).toContain('class="cpm-side-status is-warn"');
    expect(html).toContain(`title="${hint}"`);
    expect(html).toContain(indicator.text);
    expect(renderToStaticMarkup(<SidebarStatusView collapsed indicator={{ tone: 'ok', text: '语音模型已配置' }} hint={hint} onOpen={onOpen} />)).toContain('class="cpm-side-rail-status"');
  });
});

describe('接线与挂载', () => {
  it('两态的 onOpen 都是 openReadiness——点了打开就绪中心，不再打开设置弹窗', () => {
    for (const collapsed of [true, false]) {
      seedStore(useReadiness, { open: false });
      let element: ReactElement<{ onOpen: () => void }> | undefined;
      function Probe(): null {
        element = SidebarStatus({ collapsed }) as ReactElement<{ onOpen: () => void }>;
        return null;
      }
      renderWith(<Probe />);
      expect(element?.type).toBe(SidebarStatusView);
      element!.props.onOpen();
      expect(useReadiness.getState().open).toBe(true);
      expect(useSettingsModal.getState().open).toBe(false);
    }
  });

  it('一句话与抽屉同一份事实：空闲时必需项没就绪 → 告警 +「还不能开始」；体检还没到只看链路', () => {
    const blocked = renderWith(<SidebarStatus collapsed={false} />, BRAIN_MISSING);
    expect(blocked).toContain('class="cpm-side-status is-warn"');
    expect(blocked).toContain(zh.setup.summary.blocked(['任务模型']));
    const unknown = renderWith(<SidebarStatus collapsed={false} />);
    expect(unknown).toContain('class="cpm-side-status"');
    expect(unknown).toContain(`语音模型已配置 · ${zh.shell.sidebar.singleVoiceSession}`);
  });

  it('账户提供方给了专门一句、且只缺它那项：换成它的话，点开走它给的落点而不是就绪中心', () => {
    const restore = useFakeAccount();
    try {
      const html = renderWith(<SidebarStatus collapsed={false} />, BRAIN_MISSING);
      expect(html).toContain('class="cpm-side-status is-warn"');
      expect(html).toContain(FAKE_ACCOUNT_WORDS.blocked);
      expect(html).toContain(`title="${FAKE_ACCOUNT_WORDS.hint}"`);
      expect(html).not.toContain(zh.setup.summary.blocked(['任务模型']));
      for (const collapsed of [true, false]) {
        seedStore(useReadiness, { open: false });
        let element: ReactElement<{ onOpen: () => void }> | undefined;
        function Probe(): null {
          element = SidebarStatus({ collapsed }) as ReactElement<{ onOpen: () => void }>;
          return null;
        }
        renderWith(<Probe />, BRAIN_MISSING);
        element!.props.onOpen();
        // 落点是提供方给的 open()（这里是空操作），所以就绪中心不该被打开
        expect(useReadiness.getState().open).toBe(false);
      }
    } finally {
      restore();
    }
    // 没有提供方（公开发行的缺省形态）：照旧「任务模型未就绪」+ 打开就绪中心
    const plain = renderWith(<SidebarStatus collapsed={false} />, BRAIN_MISSING);
    expect(plain).toContain(zh.setup.summary.blocked(['任务模型']));
    expect(plain).not.toContain(FAKE_ACCOUNT_WORDS.blocked);
  });

  it('就绪中心抽屉挂在 SidebarNav 里（展开 / 收起两态都在），关着时不出任何标记', () => {
    for (const collapsed of [true, false]) {
      let nav: ReactElement | undefined;
      function Probe(): null {
        nav = SidebarNav({ collapsed, activeTasks: 0 }) as ReactElement;
        return null;
      }
      renderWith(<Probe />);
      expect(find(nav, (element) => element.type === ReadinessDrawer)).toBeDefined();
      seedStore(useUiLayout, { sidebarCollapsed: collapsed, sidebarCollapsedGroups: [] });
      const html = renderWith(
        <AppShell>
          <div />
        </AppShell>,
      );
      expect(html).toContain(collapsed ? 'cpm-side-rail-status' : 'cpm-side-status');
      expect(html).not.toContain('cpm-readiness');
    }
  });
});
