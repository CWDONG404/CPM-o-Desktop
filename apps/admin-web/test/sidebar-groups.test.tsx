/**
 * 侧栏按分组展示 + 已归档 + 收起态图标栏（components/sidebar/*）：
 * - groupSidebarSessions：默认分组置顶、groupId 指向已删分组归默认、组内按开始时间倒序、当前会话排除、空组保留；
 * - sortArchivedSessions / sessionMoveTargets / moveTargetGroupId / toggleCollapsedGroup；
 * - SSR：展开态出分组头（默认分组 + 用户分组 + 计数），空用户分组「暂无会话」，折叠的分组不出行；
 *   列表头不再有归档切换（00-01：已归档挪到列表底部的折叠组，用例见 sidebar-archived-group.test.tsx）；
 *   收起态不再渲染每会话一行的点阵（没有 .cpm-side-row），改为 36×36 的图标按钮（.cpm-side-rail-btn）；
 * - 底部就绪状态点（X1）只在这里看收起态的按钮形态；点击 / 接线 / 抽屉挂载见 sidebar-readiness-entry.test.tsx。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionGroupItem, SessionListItem, SessionStateMessage } from '@cpmo/protocol';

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
import {
  MOVE_TO_NEW_GROUP,
  groupSidebarSessions,
  moveTargetGroupId,
  sessionMoveTargets,
  sortArchivedSessions,
  toggleCollapsedGroup,
} from '../src/components/sidebar/sidebarGroups';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useUiLayout } from '../src/store/uiLayout';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';
import { CODING_FRONT_IN_NEW_TAB } from '../src/codingFront';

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

function group(id: string, name: string, sortOrder = 0): SessionGroupItem {
  return { id, name, sortOrder, createdAt: NOW, updatedAt: NOW };
}

describe('groupSidebarSessions', () => {
  const groups = [group('g-work', '工作', 0), group('g-life', '生活', 1)];

  it('默认分组置顶、其后用户分组按给定顺序；组内按开始时间倒序', () => {
    const result = groupSidebarSessions([item('a', 1), item('b', 3, 'g-work'), item('c', 2), item('d', 5, 'g-work')], groups, '默认分组');
    expect(result.map((entry) => [entry.id, entry.name, entry.isDefault, entry.items.map((s) => s.sessionId)])).toEqual([
      ['default', '默认分组', true, ['c', 'a']],
      ['g-work', '工作', false, ['d', 'b']],
      ['g-life', '生活', false, []],
    ]);
  });

  it('groupId 指向已删的分组 → 归默认分组；排除当前会话；空的用户分组保留', () => {
    const result = groupSidebarSessions([item('a', 1, 'g-gone'), item('live', 9), item('b', 2, 'g-life')], groups, '默认分组', ['live']);
    expect(result.map((entry) => entry.items.map((s) => s.sessionId))).toEqual([['a'], [], ['b']]);
  });

  it('没有用户分组也有默认分组（空数组）', () => {
    expect(groupSidebarSessions([], [], '默认分组')).toEqual([{ id: 'default', name: '默认分组', isDefault: true, items: [] }]);
  });
});

describe('已归档 / 移动目标 / 折叠集合', () => {
  it('已归档按归档时间倒序，缺归档时间的排后、再按开始时间', () => {
    const list = [item('a', 1, 'default', { archivedAt: 10 }), item('b', 5), item('c', 2, 'default', { archivedAt: 30 }), item('d', 7)];
    expect(sortArchivedSessions(list).map((s) => s.sessionId)).toEqual(['c', 'a', 'd', 'b']);
  });

  it('移动目标：所在组打勾；指向已删分组时按默认分组算；末尾新建分组', () => {
    const groups = [group('g-1', '周报')];
    const words = { defaultName: '默认分组', newGroupEllipsis: '新建分组…' };
    expect(sessionMoveTargets(groups, 'g-gone', words)).toEqual([
      { key: 'move:default', label: '默认分组', current: true },
      { key: 'move:g-1', label: '周报', current: false },
      { key: MOVE_TO_NEW_GROUP, label: '新建分组…', current: false },
    ]);
    expect(moveTargetGroupId('move:g-1')).toBe('g-1');
    expect(moveTargetGroupId('move:default')).toBe('default');
    expect(moveTargetGroupId(MOVE_TO_NEW_GROUP)).toBeNull();
    expect(moveTargetGroupId('archive')).toBeNull();
  });

  it('折叠集合切换', () => {
    expect(toggleCollapsedGroup([], 'g-1')).toEqual(['g-1']);
    expect(toggleCollapsedGroup(['default', 'g-1'], 'g-1')).toEqual(['default']);
  });
});

function renderShell(sessions: SessionListItem[], groups: SessionGroupItem[] = [], path = '/'): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['sessions', 200, 'exclude'], sessions);
  client.setQueryData(['session-groups'], groups);
  client.setQueryData(['tasks'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AppShell>
          <div />
        </AppShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 列表头（.cpm-side-list-head）那一段 markup：到滚动区（.cpm-side-scroll）开始为止。 */
function listHead(html: string): string {
  const start = html.indexOf('<div class="cpm-side-list-head"');
  const end = html.indexOf('<div class="cpm-side-scroll"', start);
  return start >= 0 && end > start ? html.slice(start, end) : '';
}

const count = (html: string, pattern: RegExp): number => html.match(pattern)?.length ?? 0;

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null, followed: null, delegations: [] } as Partial<InteractionSessionState>);
  seedStore(useUiLayout, { sidebarCollapsed: false, sidebarCollapsedGroups: [] });
});

describe('展开态：按分组展示', () => {
  it('出「会话」标题栏 + 新建分组按钮（不再有已归档切换）+ 分组头（默认分组置顶、计数），空用户分组显示「暂无会话」', () => {
    const html = renderShell([item('a', NOW - 1000), item('b', NOW - 2000, 'g-work')], [group('g-work', '工作'), group('g-empty', '空的')]);
    expect(html).toContain('cpm-side-list-head');
    expect(html).toContain(`aria-label="${zh.groups.newGroup}"`);
    // 列表头只剩「会话」+ 新建分组一个小按钮：已归档挪到列表底部的折叠组
    const head = listHead(html);
    expect(head).toContain(zh.groups.title);
    expect(count(head, /class="cpm-side-mini-btn/g)).toBe(1);
    expect(head).not.toContain(zh.archive.title);
    expect(html).not.toContain('cpm-side-list-back');
    expect(count(html, /class="cpm-side-group-head/g)).toBe(3);
    expect(html.indexOf(zh.groups.defaultName)).toBeLessThan(html.indexOf('工作'));
    expect(html.indexOf('工作')).toBeLessThan(html.indexOf('空的'));
    expect(count(html, new RegExp(`>${zh.groups.empty}<`, 'g'))).toBe(1);
    expect(count(html, /class="cpm-side-row[ "]/g)).toBe(2);
    // 默认分组没有「⋯」（不可改名 / 删除），两个用户分组各一个
    expect(count(html, new RegExp(`aria-label="${zh.groups.actions}"`, 'g'))).toBe(2);
    expect(count(html, new RegExp(`aria-label="${zh.groups.newSessionInGroup}"`, 'g'))).toBe(3);
  });

  it('01-01：开始页上侧栏「新会话」不用主色（页面只留「开始说话」一个主操作）', () => {
    const html = renderShell([item('a', NOW - 1000)], [], '/');
    expect(html).toContain(zh.newSession);
    expect(html).not.toContain('ant-btn-primary');
  });

  it('折叠的分组不出行（aria-expanded=false）', () => {
    seedStore(useUiLayout, { sidebarCollapsed: false, sidebarCollapsedGroups: ['g-work'] });
    const html = renderShell([item('a', NOW - 1000), item('b', NOW - 2000, 'g-work')], [group('g-work', '工作')]);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('会话 a');
    expect(html).not.toContain('会话 b');
  });

  it('一个会话、一个分组都没有：只出空态提示，不出分组头', () => {
    const html = renderShell([]);
    expect(html).toContain(zh.empty);
    expect(html).not.toContain('cpm-side-group-head');
  });
});

describe('收起态：图标栏', () => {
  it('不再给每个历史会话画点（没有 .cpm-side-row），改为 36×36 图标按钮；导航与设置同规格', () => {
    seedStore(useUiLayout, { sidebarCollapsed: true, sidebarCollapsedGroups: [] });
    const html = renderShell(Array.from({ length: 20 }, (_, index) => item(`s-${index}`, NOW - index * 1000)));
    expect(html).not.toContain('cpm-side-row');
    expect(html).not.toContain('会话 s-0');
    expect(html).not.toContain('cpm-side-group-head');
    expect(html).toContain(`aria-label="${zh.expand}"`);
    expect(html).toContain(`aria-label="${zh.newSession}"`);
    expect(html).toContain(`aria-label="${zh.rail.sessions}"`);
    // 00-03：搜索入口收起态也有（同展开态：跳成果页）
    expect(html).toContain(`aria-label="${zh.searchSessionsAndArtifacts}"`);
    // 展开 / 新会话 / 搜索 / 会话列表 4 个 + 6 个导航 + 设置；开发环境（有 Coding 前台地址）再加一个「Coding 前台」入口
    expect(count(html, /cpm-side-rail-btn/g)).toBe(CODING_FRONT_IN_NEW_TAB ? 12 : 11);
    if (CODING_FRONT_IN_NEW_TAB) expect(html).toContain(`aria-label="${zh.openCoding}"`);
    // 00-03 / X1：底部状态点是可点的按钮（打开就绪中心），悬停文案照旧
    expect(html).toMatch(/<button type="button" aria-label="[^"]+" class="cpm-side-rail-status/);
    // 01-01：首页只留「开始说话」一个主操作——新会话在开始页也只是浅强调色（is-accent，不再 is-active 满色）；
    // 没有当前会话时不出「回到当前会话」
    expect(html).toMatch(/class="cpm-side-rail-btn is-accent"[^>]*aria-label="|aria-label="[^"]*"[^>]*class="cpm-side-rail-btn is-accent"/);
    expect(html).not.toContain('is-active is-accent');
    expect(html).not.toContain(zh.rail.backToLive);
  });

  it('有进行中的会话：多一个带脉冲红点的按钮直达对话页', () => {
    seedStore(useUiLayout, { sidebarCollapsed: true, sidebarCollapsedGroups: [] });
    const live: SessionStateMessage = { type: 'session.state', active: true, muted: false, sessionId: 's-live', startedAt: NOW };
    seedStore(useInteractionSessionStore, { status: 'connected', session: live } as Partial<InteractionSessionState>);
    const html = renderShell([], [], '/chat');
    expect(html).toContain(`aria-label="${zh.rail.backToLive}"`);
    expect(html).toContain('cpm-side-rail-live-dot');
  });
});
