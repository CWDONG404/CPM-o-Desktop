/**
 * 侧栏「当前会话」与历史列表（layout/AppShell.tsx → components/sidebar/GroupedSessionList）：
 * - 会话结束后 store 仍留着 session（active=false，对话页继续展示），这条会话必须回到历史列表——
 *   e8eec64 起侧栏只取 session 不看 status，结束到刷新 / 开新会话之前侧栏里找不到它；
 * - 会话进行中：顶部「当前会话」行展示它，历史里不重复；
 * - 连接新会话期间：上一条留在历史里，当前行显示「连接中…」（connect 已清掉上一条的 session；防御用例照旧喂一条已结束的，也不算当前会话）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionListItem, SessionStateMessage } from '@cpmo/protocol';

// 本仓前端测试没有 DOM：store 的 dev 调试口与外观 store 载入时就碰 window——先摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { AppShell, currentSidebarSession } from '../src/layout/AppShell';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { formatClock } from '../src/api/sessions';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').shell.sidebar;

function listItem(sessionId: string, title: string, overrides: Partial<SessionListItem> = {}): SessionListItem {
  const startedAt = Date.now() - 10 * 60_000;
  return {
    sessionId,
    inputMode: 'duplex',
    modelState: 'listen',
    toolCallCount: 0,
    firstReplyMs: 0,
    startedAt,
    endedAt: startedAt + 5 * 60_000,
    durationMs: 5 * 60_000,
    unitCount: 300,
    utteranceCount: 4,
    forkPath: 'root',
    status: 'closed',
    pinned: false,
    title,
    titleSource: 'auto-user',
    groupId: 'default',
    archived: false,
    ...overrides,
  };
}

function state(sessionId: string, active: boolean, extra: Partial<SessionStateMessage> = {}): SessionStateMessage {
  return { type: 'session.state', active, muted: false, sessionId, startedAt: Date.now() - 5 * 60_000, ...extra };
}

function renderShell(sessions: SessionListItem[]): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // 侧栏主列表 = 未归档的 200 条（useSessionList(200, 'exclude')）+ 用户分组
  client.setQueryData(['sessions', 200, 'exclude'], sessions);
  client.setQueryData(['session-groups'], []);
  client.setQueryData(['tasks'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AppShell>
          <div />
        </AppShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const setSession = (partial: Partial<InteractionSessionState>): void => seedStore(useInteractionSessionStore, partial);

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  setSession({ status: 'idle', session: null });
});

describe('currentSidebarSession', () => {
  it('只有连接期间且 session.active 才算当前会话', () => {
    const live = state('s-1', true);
    expect(currentSidebarSession('connected', live)).toBe(live);
    expect(currentSidebarSession('connecting', live)).toBe(live);
    // 结束后：store 还留着 session（active=false）
    expect(currentSidebarSession('idle', state('s-1', false))).toBeNull();
    // 防御：status 已 idle 时即便 session 还标着 active 也不算
    expect(currentSidebarSession('idle', live)).toBeNull();
    // 防御：连接中 store 里还留着上一条（已结束）会话（connect 已清掉它，这里防别的情形）
    expect(currentSidebarSession('connecting', state('s-old', false))).toBeNull();
    expect(currentSidebarSession('connected', null)).toBeNull();
  });
});

describe('侧栏会话列表', () => {
  it('刚结束的会话回到历史列表（不再从侧栏消失）', () => {
    setSession({ status: 'idle', session: state('s-ended', false) });
    const html = renderShell([listItem('s-ended', '刚结束的那条'), listItem('s-older', '更早的一条')]);
    expect(html).toContain('刚结束的那条');
    expect(html).toContain('更早的一条');
    expect(html).not.toContain(zh.currentSession);
  });

  it('会话进行中：当前会话行展示它，历史里不重复', () => {
    setSession({ status: 'connected', session: state('s-live', true) });
    const html = renderShell([listItem('s-live', '进行中的那条', { status: 'active', endedAt: undefined }), listItem('s-older', '更早的一条')]);
    expect(html).toContain(zh.currentSession);
    expect(html).not.toContain('进行中的那条');
    expect(html).toContain('更早的一条');
  });

  it('会话有标题：当前会话行用标题（与对话页头部同名），没有标题才用「14:05 起的会话」', () => {
    const titled = state('s-live', true, { title: '周三下午的产品评审会安排' });
    setSession({ status: 'connected', session: titled });
    const html = renderShell([listItem('s-older', '更早的一条')]);
    expect(html).toContain('周三下午的产品评审会安排');
    expect(html).not.toContain(getMessages('zh-CN').shell.session.sessionSince(formatClock(titled.startedAt as number)));

    const untitled = state('s-live', true, { title: '   ' });
    setSession({ status: 'connected', session: untitled });
    expect(renderShell([listItem('s-older', '更早的一条')])).toContain(getMessages('zh-CN').shell.session.sessionSince(formatClock(untitled.startedAt as number)));
  });

  it('连接新会话期间：上一条（已结束）留在历史里，当前行显示「连接中…」', () => {
    setSession({ status: 'connecting', session: state('s-prev', false, { error: '上次的错误' }) });
    const html = renderShell([listItem('s-prev', '上一条会话')]);
    expect(html).toContain(zh.currentSession);
    expect(html).toContain(zh.connecting);
    expect(html).not.toContain(zh.voiceModelNotConnected);
    expect(html).toContain('上一条会话');
  });

  it('连上了但语音模型拒绝（active=false + error）：当前行如实显示未连上', () => {
    setSession({ status: 'connected', session: { type: 'session.state', active: false, muted: false, error: '通道被占用', errorKind: 'busy' } });
    const html = renderShell([listItem('s-older', '更早的一条')]);
    expect(html).toContain(zh.voiceModelNotConnected);
    expect(html).toContain('更早的一条');
  });
});
