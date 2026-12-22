/**
 * 回放页空会话与右栏收起（01-04）：假 /api/v1 服务端 + 页面真实的取数定义预取 → 静态渲染整页，核对——
 * - 没有 unit、对话、任务（只有一条链路报错）：整页一个空状态，标题是一句人话、带下一步、「去设置」与「详情」；
 *   不再同时出时间轴卡 / 对话卡 / 右栏三张卡；页头摘要不写「0 拍」「0 个后台任务」；
 * - 什么提示都没有：「这次会话没有留下内容」+「开始新会话」；
 * - 本窗口正连着（进行中）：不算空，照常出时间轴与对话；
 * - 有对话、没有任务与统计：右栏任务卡收成一行、「这次表现」不出、切换记录一行；「时钟 N 拍」不再重复。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDetailPayload, SessionTranscriptItem } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 0,
    clearInterval: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import SessionReplayPage from '../src/pages/SessionReplayPage';
import { replayQueries } from '../src/hooks/useSessionReplay';
import { fetchTasks } from '../src/api/admin';
import { useLocaleStore } from '../src/i18n/locale';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';
import { mockApi, NOT_FOUND, pageAfter, type MockApi } from './helpers/mockApi';

const zh = getMessages('zh-CN');
const ID = 'sess_empty';
const T0 = Date.UTC(2026, 9, 1, 2, 0, 0);
const UNCONFIGURED = '语音模型未配置：请在「设置 › 模型与端点 › 前台语音模型」填写模型端点（MiniCPM-o 5.5 backend WebSocket 地址）后重新开始会话。';

function detail(overrides: Partial<SessionDetailPayload['session']> = {}, unitCount = 0): SessionDetailPayload {
  return {
    session: { sessionId: ID, inputMode: 'duplex', modelState: 'listen', toolCallCount: 0, firstReplyMs: 0, startedAt: T0, endedAt: T0 + 2_000, durationMs: 2_000, unitCount, utteranceCount: 0, forkPath: 'root', status: 'closed', pinned: false, title: '', titleSource: 'auto-user', groupId: 'default', archived: false, ...overrides },
    events: Array.from({ length: unitCount }, (_, index) => ({ id: `unit-${index}`, ts: T0 + index * 1_000, stage: 'listen', payload: `unit #${index}` })),
    toolCalls: [],
    messages: [],
  };
}
const tr = (id: number, role: SessionTranscriptItem['role'], source: SessionTranscriptItem['source'], text: string): SessionTranscriptItem => ({ id, seq: id, ts: T0 + id * 500, role, source, text });

let api: MockApi | undefined;

async function renderPage(fixture: { detail: SessionDetailPayload; transcript: SessionTranscriptItem[] }): Promise<string> {
  api = mockApi({
    [`/api/v1/sessions/${ID}`]: () => fixture.detail,
    [`/api/v1/sessions/${ID}/utterances`]: () => [],
    [`/api/v1/sessions/${ID}/transcript`]: (url) => pageAfter(fixture.transcript, url, ID),
    [`/api/v1/sessions/${ID}/task-events`]: (url) => pageAfter([], url, ID),
    '/api/v1/wire/sessions/lookup': () => NOT_FOUND,
    '/api/v1/tasks': () => [],
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await Promise.all([
    client.prefetchQuery(replayQueries.detail(ID)),
    client.prefetchQuery(replayQueries.utterances(ID)),
    client.prefetchQuery(replayQueries.history(ID)),
    client.prefetchQuery(replayQueries.wire(ID)),
    client.prefetchQuery({ queryKey: ['tasks'], queryFn: fetchTasks }),
  ]);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/sessions/${ID}`]}>
        <Routes>
          <Route path="/sessions/:id" element={<SessionReplayPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' }));
afterEach(() => {
  api?.restore();
  api = undefined;
});

describe('回放页：空会话只给一个整体空状态', () => {
  it('只有一条「未配置」报错：一句人话 + 下一步 +「去设置」+「详情」，时间轴 / 对话 / 右栏卡片都不出', async () => {
    const html = await renderPage({ detail: detail(), transcript: [tr(1, 'system', 'notice', UNCONFIGURED)] });
    expect(html.match(/cpm-replay-empty/g)).toHaveLength(1);
    expect(html).toContain('data-failure="unconfigured"');
    expect(html).toContain(zh.replay.notice.kinds.unconfigured);
    expect(html).toContain(zh.replay.empty.next.unconfigured);
    expect(html).toContain(`>${zh.common.goSettings}<`);
    expect(html).toContain(`>${zh.replay.empty.newSession}<`);
    expect(html).toContain(`>${zh.replay.notice.details}<`);
    // 原文收在「详情」里（默认收起），同一事实不再说多遍
    expect(html).not.toContain(UNCONFIGURED);
    for (const repeated of [zh.replay.timeline.empty, zh.replay.tasks.empty, zh.replay.conversation.empty, zh.replay.tasks.title, zh.replay.stats.title, zh.rotation.replay.empty, zh.replay.summary.units(0), zh.replay.summary.tasks(0)]) {
      expect(html, repeated).not.toContain(repeated);
    }
  });

  it('什么提示都没有：「这次会话没有留下内容」+ 一句说明 +「开始新会话」', async () => {
    const html = await renderPage({ detail: detail(), transcript: [] });
    expect(html).toContain('data-failure="none"');
    expect(html).toContain(zh.replay.empty.title);
    expect(html).toContain(zh.replay.empty.body);
    expect(html).toContain(`>${zh.replay.empty.newSession}<`);
    expect(html).not.toContain(zh.common.goSettings);
  });

  it('本窗口正连着（进行中）：不算空会话，照常出时间轴与对话', async () => {
    seedStore(useInteractionSessionStore, { status: 'connected', session: { sessionId: ID } as never });
    try {
      const html = await renderPage({ detail: detail({ status: 'active', endedAt: undefined }), transcript: [] });
      expect(html).not.toContain('cpm-replay-empty');
      expect(html).toContain('cpm-replay-timeline-empty');
      expect(html).toContain(zh.replay.conversation.title);
    } finally {
      seedStore(useInteractionSessionStore, { status: 'idle', session: null });
    }
  });
});

describe('回放页：右栏没有数据的卡片收起', () => {
  it('有对话、没有任务与统计：任务卡一行、「这次表现」不出、切换记录一行；页头「N 拍」带释义且只此一处', async () => {
    const html = await renderPage({ detail: detail({}, 2), transcript: [tr(1, 'user', 'asr', '你好'), tr(2, 'assistant', 'model', '你好呀')] });
    expect(html).not.toContain('cpm-replay-empty');
    expect(html).toMatch(new RegExp(`cpm-replay-tasks-empty[^>]*><span[^>]*>${zh.replay.tasks.title}</span> <span[^>]*>${zh.replay.tasks.empty}</span>`));
    expect(html).not.toContain('cpm-replay-stats');
    expect(html).not.toContain(zh.replay.stats.title);
    expect(html).toContain('cpm-rotation-records-empty');
    expect(html).toMatch(new RegExp(`cpm-replay-summary.*class="cpm-beat-term"[^>]*>${zh.replay.summary.units(2)}<`));
    expect(html).not.toContain(zh.replay.summary.tasks(0));
  });

  it('有统计（首响 / 工具调用）：「这次表现」照常出，不再有「时钟」一行', async () => {
    const html = await renderPage({ detail: detail({ firstReplyMs: 900, toolCallCount: 2 }, 2), transcript: [tr(1, 'user', 'asr', '你好')] });
    expect(html).toContain('cpm-replay-stats');
    expect(html).toContain(zh.replay.stats.firstReply);
    expect(html).toContain('0.9 s');
    expect(html).toContain(zh.replay.stats.toolCallsValue(2));
  });
});
