/**
 * 对话页页头「⋯」更多与右栏「全部任务」入口（01-07）：
 * - 页头「⋯」原先点了没反应：现在有会话（进行中 / 回灌的上一会话）时可点，菜单 = 查看会话详情 + 导出会话（导出走下载链接）；
 *   还没有会话时不可用；
 * - 右栏后台任务 tab 末尾一行「全部任务在「任务」页」直达 /tasks（等回灌时不出）；右栏默认展开不变。
 * 本仓前端测试没有 DOM：静态渲染（renderToStaticMarkup）读 store 初始状态，播种用 helpers/ssrStore.seedStore。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
    location: { protocol: 'http:', host: '127.0.0.1:46173', hostname: '127.0.0.1', search: '' },
    localStorage,
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

import ChatPage from '../src/pages/ChatPage';
import { chatHeaderMoreItems } from '../src/components/chat/ChatHeaderMore';
import { sessionExportUrl } from '../src/api/sessions';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const DISABLED = /\sdisabled(=""|\s|>)/;

function render(): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['sessions', 50], []);
  client.setQueryData(['tasks'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const seed = (partial: Partial<InteractionSessionState>): void => seedStore(useInteractionSessionStore, partial);
const moreButton = (html: string): string => html.match(/<button[^>]*cpm-chat-header-more[^>]*>/)?.[0] ?? '';

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seed({ status: 'idle', session: null, hydrated: null, followed: null, transcript: [], units: [], delegations: [], delegationEvents: [], awaitingHydrate: false });
});

describe('对话页页头「⋯」更多', () => {
  it('还没有会话：按钮不可用', () => {
    const html = render();
    expect(moreButton(html)).toContain(`aria-label="${zh.chat.header.more}"`);
    expect(moreButton(html)).toMatch(DISABLED);
  });

  it('回灌了上一会话：按钮可点，菜单 = 查看会话详情 + 导出会话（导出是下载链接）', () => {
    seed({ hydrated: { wireSessionId: 'interaction-old', coreSessionId: 'core-old', firstAt: 1_699_999_000_000, lastAt: 1_699_999_600_000 } });
    expect(moreButton(render())).not.toMatch(DISABLED);
    const items = chatHeaderMoreItems('core-old', zh.chat.header.menu);
    expect(items.map((item) => (item !== null && 'key' in item ? item.key : undefined))).toEqual(['detail', 'export']);
    const exportLabel = renderToStaticMarkup(<>{items[1] !== null && items[1] !== undefined && 'label' in items[1] ? items[1].label : null}</>);
    expect(exportLabel).toBe(`<a href="${sessionExportUrl('core-old')}">${zh.chat.header.menu.export}</a>`);
  });

  it('有连接 trace id 才多出「复制 Trace ID」；空字符串与缺省都不出', () => {
    const words = zh.chat.header.menu;
    const keys = (traceId?: string): Array<string | undefined> =>
      chatHeaderMoreItems('core-old', words, traceId).map((item) => (item !== null && 'key' in item ? item.key : undefined));
    expect(keys()).toEqual(['detail', 'export']);
    expect(keys('')).toEqual(['detail', 'export']);
    expect(keys('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')).toEqual(['detail', 'export', 'copyTraceId']);
  });
});

describe('对话页右栏', () => {
  it('后台任务 tab 末尾直达「任务」页（复用 allTasksHint）；右栏默认展开', () => {
    const html = render();
    expect(html).toContain('cpm-chat-aside');
    expect(html).toMatch(new RegExp(`<a[^>]*class="cpm-chat-aside-all-tasks"[^>]*href="/tasks"[^>]*>${zh.chat.aside.allTasksHint}`));
    expect(html).toContain(zh.chat.aside.noTasks);
  });

  it('等回灌时不出（任务马上就到，先不说「暂无」也不给入口）', () => {
    seed({ awaitingHydrate: true });
    const html = render();
    expect(html).not.toContain('cpm-chat-aside-all-tasks');
    expect(html).not.toContain(zh.chat.aside.noTasks);
  });
});
