/**
 * 对话页跟随态横幅（桌宠 / 对话页同步的设计说明 §4.3 / §5）：
 * 桌宠持有会话、本窗口在跟随（store.followed 非空、status=idle）时，对话页不能再说「上一会话（已结束）」——
 * 横幅要写明「会话在桌宠中进行 · 实时跟随」，「新会话」按钮禁用（单 MiniCPM-o 5.5 通道）；侧栏顶部出「会话进行中（桌宠）」。
 * 反证：没在跟随、只有回灌视图时照旧是「上一会话（已结束）」+ 可点的「新会话」。
 * 本仓前端测试没有 DOM：静态渲染（renderToStaticMarkup）读 store 初始状态，播种用 helpers/ssrStore.seedStore。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStateMessage } from '@cpmo/protocol';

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
import { AppShell } from '../src/layout/AppShell';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const PET_WORDS = '桌宠里刚说的那句话';

function liveSession(sessionId: string): SessionStateMessage {
  return { type: 'session.state', active: true, muted: false, sessionId, startedAt: 1_700_000_000_000, title: '查天气' };
}

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['sessions', 50], []);
  client.setQueryData(['tasks'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const seed = (partial: Partial<InteractionSessionState>): void => seedStore(useInteractionSessionStore, partial);

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seed({
    status: 'idle',
    session: null,
    hydrated: null,
    followed: null,
    transcript: [],
    units: [],
    delegations: [],
    delegationEvents: [],
    awaitingHydrate: false,
  });
});

describe('对话页：跟随态横幅', () => {
  it.each([false, true])('切换时持续显示输入暂停提示，初始化成功后移除（跟随=%s）', (following) => {
    const session = { ...liveSession('switching-session'), switching: true, backendPhase: 'preparing' as const };
    seed({
      status: following ? 'idle' : 'connected',
      session,
      followed: following ? { wireSessionId: 'interaction-switch', sessionId: session.sessionId, synced: true } : null,
    });
    for (const generation of [2, 3]) {
      seed({ session: { ...session, modelGeneration: generation } });
      const html = render(<ChatPage />);
      expect(html).toContain('data-session-switching="true"');
      expect(html).toContain('role="status"');
      expect(html).toContain('anticon-loading');
      expect(html).toContain(zh.shell.voiceLink.label.switching);
    }
    seed({ session: { ...session, switching: false, backendPhase: 'ready' } });
    const ready = render(<ChatPage />);
    expect(ready).not.toContain('data-session-switching');
    expect(ready).not.toContain(zh.shell.voiceLink.label.switching);
  });

  it('切换超时显示服务端错误，不继续显示等待提示', () => {
    seed({ status: 'connected', session: { ...liveSession('switching-session'),
      active: false, switching: true, errorKind: 'closed', error: '会话切换超时' } });
    const html = render(<ChatPage />);
    expect(html).toContain('会话切换超时');
    expect(html).not.toContain('data-session-switching');
  });

  it('跟随桌宠持有的会话：横幅写「桌宠 · 实时跟随」，不出现「上一会话（已结束）」，「新会话」禁用', () => {
    seed({
      session: liveSession('core-pet'),
      followed: { wireSessionId: 'interaction-1700000000000-1', sessionId: 'core-pet', synced: true },
      transcript: [{ id: 1, role: 'assistant', text: PET_WORDS, ts: 1_700_000_001_000, turn: 1 }],
    });
    const html = render(<ChatPage />);
    expect(html).toContain(zh.chat.notice.followingPet);
    expect(html).toContain('桌宠');
    expect(html).not.toContain(zh.chat.header.previousSessionEnded);
    expect(html).not.toContain(zh.chat.notice.replayHint);
    expect(html).toContain(PET_WORDS);
    // 「新会话」按钮禁用（antd 禁用按钮带 disabled 属性）
    const button = html.match(/<button[^>]*>(?:(?!<\/button>).)*新会话/s)?.[0] ?? '';
    expect(button).toContain('disabled');
  });

  it('即便 store 里还留着上一次的回灌信息，跟随态优先：仍不出现「上一会话（已结束）」', () => {
    seed({
      session: liveSession('core-pet'),
      hydrated: { wireSessionId: 'interaction-old', coreSessionId: 'core-old', firstAt: 1_699_999_000_000, lastAt: 1_699_999_600_000 },
      followed: { wireSessionId: 'interaction-1700000000000-1', sessionId: 'core-pet', synced: true },
    });
    const html = render(<ChatPage />);
    expect(html).toContain(zh.chat.notice.followingPet);
    expect(html).not.toContain(zh.chat.header.previousSessionEnded);
  });

  it('反证：没在跟随、只有回灌视图 → 「上一会话（已结束）」+ 可点的「新会话」', () => {
    seed({
      hydrated: { wireSessionId: 'interaction-old', coreSessionId: 'core-old', firstAt: 1_699_999_000_000, lastAt: 1_699_999_600_000 },
    });
    const html = render(<ChatPage />);
    expect(html).toContain(zh.chat.header.previousSessionEnded);
    expect(html).not.toContain(zh.chat.notice.followingPet);
    const button = html.match(/<button[^>]*>(?:(?!<\/button>).)*新会话/s)?.[0] ?? '';
    expect(button).not.toContain('disabled');
  });
});

describe('侧栏：跟随态', () => {
  it('顶部出「当前会话 · 会话进行中（桌宠）」；它的标题收进悬停 / 右键详情，行上不再出第二行', () => {
    seed({
      session: liveSession('core-pet'),
      followed: { wireSessionId: 'interaction-1700000000000-1', sessionId: 'core-pet', synced: true },
    });
    const html = render(
      <AppShell>
        <div />
      </AppShell>,
    );
    expect(html).toContain(zh.shell.sidebar.currentSession);
    expect(html).toContain(zh.shell.sidebar.heldByPet);
    // 标题在详情里（sessionRowDetails，见 sidebar-session-row.test.tsx），侧栏行只留状态圆点 + 名称
    expect(html).not.toContain('查天气');
    expect(html).not.toContain('cpm-side-row-meta');
  });

  it('反证：没在跟随也没有会话 → 没有「当前会话」', () => {
    const html = render(
      <AppShell>
        <div />
      </AppShell>,
    );
    expect(html).not.toContain(zh.shell.sidebar.currentSession);
    expect(html).not.toContain(zh.shell.sidebar.heldByPet);
  });
});
