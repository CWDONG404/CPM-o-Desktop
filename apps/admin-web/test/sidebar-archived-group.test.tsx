/**
 * 侧栏「已归档 (n)」折叠组（00-01，components/sidebar/ArchivedSessionGroup）：
 * - 列表底部、所有分组之后；n 取挂载时 archived=only 那份缓存，默认折叠（不出行）；n=0 / 还没取到时整组不出；
 * - 展开态侧栏与收起态「会话」弹层（SidebarSessionList variant=compact）都有；
 * - 展开后按归档时间倒序出行，行尾小图标 = 取消归档 / 删除；条数拉满一页写成 200+。
 * 列表头（不再有归档切换）与分组归集见 sidebar-groups.test.tsx。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionGroupItem, SessionListItem } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  // 侧栏折叠 / 分组折叠经 zustand persist（store/uiLayout）写 localStorage：node 环境摆一个内存版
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

import { AppShell } from '../src/layout/AppShell';
import { ArchivedSessionGroup, archivedCountLabel } from '../src/components/sidebar/ArchivedSessionGroup';
import { SidebarSessionList } from '../src/components/sidebar/SidebarSessionList';
import type { SidebarActions } from '../src/components/sidebar/useSidebarActions';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useUiLayout } from '../src/store/uiLayout';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').shell.sidebar;
const NOW = Date.now();

function item(sessionId: string, startedAt: number, groupId = 'default', overrides: Partial<SessionListItem> = {}): SessionListItem {
  return {
    sessionId,
    inputMode: 'duplex',
    modelState: 'listen',
    toolCallCount: 0,
    firstReplyMs: 0,
    startedAt,
    endedAt: startedAt + 60_000,
    durationMs: 60_000,
    unitCount: 10,
    utteranceCount: 1,
    forkPath: 'root',
    status: 'closed',
    pinned: false,
    title: `会话 ${sessionId}`,
    titleSource: 'auto-user',
    groupId,
    archived: false,
    ...overrides,
  };
}

const group = (id: string, name: string): SessionGroupItem => ({ id, name, sortOrder: 0, createdAt: NOW, updatedAt: NOW });

const ARCHIVED = [
  item('old', NOW - 9000, 'default', { archived: true, archivedAt: NOW - 5000, title: '较早归档' }),
  item('new', NOW - 8000, 'g-work', { archived: true, archivedAt: NOW - 1000, title: '刚归档' }),
];

/** archived：给了就预置 archived=only 那份缓存（侧栏挂载时取一次的「已归档」列表）。 */
function seededClient(sessions: SessionListItem[], groups: SessionGroupItem[], archived?: SessionListItem[]): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['sessions', 200, 'exclude'], sessions);
  client.setQueryData(['session-groups'], groups);
  client.setQueryData(['tasks'], []);
  if (archived !== undefined) client.setQueryData(['sessions', 200, 'only'], archived);
  return client;
}

function renderInRouter(client: QueryClient, node: React.ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const renderShell = (sessions: SessionListItem[], groups: SessionGroupItem[] = [], archived?: SessionListItem[]): string =>
  renderInRouter(
    seededClient(sessions, groups, archived),
    <AppShell>
      <div />
    </AppShell>,
  );

const count = (html: string, pattern: RegExp): number => html.match(pattern)?.length ?? 0;

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null, followed: null, delegations: [] } as Partial<InteractionSessionState>);
  seedStore(useUiLayout, { sidebarCollapsed: false, sidebarCollapsedGroups: [] });
});

describe('已归档：列表底部的折叠组（00-01）', () => {
  it('挂载时取到的条数显示成「已归档 (n)」，默认折叠（不出行），排在所有分组之后', () => {
    const html = renderShell([item('a', NOW - 1000)], [group('g-work', '工作')], ARCHIVED);
    expect(html).toContain('cpm-side-archived');
    expect(html).toMatch(/aria-expanded="false" class="cpm-side-group-head is-archived"/);
    expect(html).toContain(`>${zh.archive.title}<`);
    expect(html).toContain('>(2)<');
    expect(html).not.toContain('较早归档');
    expect(html).not.toContain('刚归档');
    expect(html.indexOf('工作')).toBeLessThan(html.indexOf('cpm-side-archived'));
  });

  it('没有已归档的会话（或还没取到）时整组不出', () => {
    expect(renderShell([item('a', NOW - 1000)], [], [])).not.toContain('cpm-side-archived');
    expect(renderShell([item('a', NOW - 1000)])).not.toContain('cpm-side-archived');
  });

  it('只有已归档、没有进行中的会话：空态提示照出，底部仍有已归档组', () => {
    const html = renderShell([], [], ARCHIVED);
    expect(html).toContain(zh.empty);
    expect(html).toContain('cpm-side-archived');
  });

  it('收起态的「会话」弹层（compact）里同样有已归档组', () => {
    const html = renderInRouter(seededClient([item('a', NOW - 1000)], [], ARCHIVED), <SidebarSessionList variant="compact" />);
    expect(html).toContain('cpm-side-sessions is-compact');
    expect(html).toContain('cpm-side-archived');
    expect(html).toContain('>(2)<');
  });

  it('展开后：按归档时间倒序出行，行尾小图标 = 取消归档 / 删除', () => {
    const actions: SidebarActions = {
      holder: null,
      groups: [],
      runRowAction: () => undefined,
      newSessionInGroup: () => undefined,
      openCreateGroup: () => undefined,
      openRenameGroup: () => undefined,
      confirmDeleteGroup: () => undefined,
    };
    const html = renderInRouter(seededClient([], [], ARCHIVED), <ArchivedSessionGroup actions={actions} runningBySession={new Map()} defaultExpanded />);
    expect(html).toContain('aria-expanded="true"');
    expect(html.indexOf('刚归档')).toBeLessThan(html.indexOf('较早归档'));
    const menu = getMessages('zh-CN').shell.sidebar.menu;
    expect(count(html, new RegExp(`aria-label="${menu.unarchive}"`, 'g'))).toBe(2);
    expect(count(html, new RegExp(`aria-label="${menu.delete}"`, 'g'))).toBe(2);
  });

  it('条数拉满一页（200）时写成 200+', () => {
    expect(archivedCountLabel(3)).toBe('3');
    expect(archivedCountLabel(200)).toBe('200+');
  });
});
