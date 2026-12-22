/**
 * 开始新会话的连接阶段，对话页不露上一会话的内容（10-04 预览 + MutationObserver 实测：点开始新会话，连接中的对话页
 * 先闪出上一会话的语音段气泡，约 22ms 后新会话的 session.state 到了才消失）。
 * - 根因：connect 清了视图却留着上一会话的 session，活动流的语音段（hooks/useReplayUtterances）按 session.sessionId 取——
 *   缓存里还有上一会话的录音段，转写已清空、认领不上，全成了独立的语音段气泡；
 * - 观察法（本仓前端测试没有 DOM，用 store 订阅代替 MutationObserver）：从点开始到新会话的 session.state 到达，store 每通知一次
 *   （对话页随之重渲染、可能上屏一次）就记下当时的会话身份，并按当时的状态把对话页活动流静态渲染一遍——每一帧都不许有上一会话；
 * - 反证：同一套渲染在上一会话结束后的视图里看得到它的语音段（观察有效，不是什么都抓不到）；新会话的 id 到了照常按新 id 显示；
 * - 两种起点：刚结束的实时会话（session 还留着、active=false）、刷新回灌的视图（session=null，语音段按 hydrated 的台账号取）。
 * - 画布（10-10 反馈「点新会话先刷出很多之前的内容」）：画布在另一个 store、切片在 ChatPage 里算，原先的渲染没把它传进活动流，
 *   结构上看不见——连接期间身份未到，sessionCanvases 给全量，所有历史会话的画布一股脑插进来；这里按 ChatPage 同一份
 *   chatCanvasSessionId + sessionCanvases 把画布也渲染进去，断言连接期间一张旧画布都不露。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasSpec, UtteranceItem } from '@cpmo/protocol';

// store 与活动流在载入时就碰 window：载入前摆最小 window（vi.hoisted 先于 import 执行）
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', search: '' },
    addEventListener: noop,
    removeEventListener: noop,
    // VU 电平轮询 / 黑帧维持只登记不真跑
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

// 麦克风 / 播放器（getUserMedia、AudioContext）在 node 里没有：换桩，其余导出照旧
vi.mock('../src/utils/audio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/audio')>()),
  createMicCapture: vi.fn(async () => ({ readLevel: () => 0, close: () => undefined })),
  PcmPlayer: class {
    enqueue(): void {}
    clear(): void {}
    close(): void {}
  },
}));
vi.mock('../src/api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/http')>()),
  apiGet: vi.fn(async () => []),
}));

import { ActivityStream } from '../src/components/workspace/ActivityStream';
import { useInteractionSessionStore, type ConnectOptions } from '../src/store/interactionSession';
import { useLocaleStore } from '../src/i18n/locale';
import { chatCanvasSessionId, sessionCanvases, useCanvases } from '../src/store/canvases';
import { seedStore } from './helpers/ssrStore';

/** 假 WebSocket：accept = 服务端接受连接（转 OPEN、触发 onopen），deliver = 服务端下行一帧。 */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeWebSocket | undefined;

  readyState: number = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.last = this;
  }

  send(): void {}

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  deliver(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const CONNECT_OPTIONS: ConnectOptions = { muteOnConnect: false, video: false };
const PREV = 'core-prev';
const NEXT = 'core-next';
const PREV_WORDS = '上一会话里说的那段话';
const NEXT_WORDS = '新会话里说的第一段话';

const state = () => useInteractionSessionStore.getState();

const utterance = (id: string, sessionId: string, text: string): UtteranceItem => ({
  id,
  sessionId,
  role: 'user',
  startedAt: 1_700_000_001_000,
  durationMs: 1_200,
  text,
  textSource: 'asr',
  unitFrom: 1,
  unitTo: 2,
  hasAudio: true,
  sampleRate: 16_000,
});

/** 语音段缓存（对话页切走前轮询取过的那份）：上一会话、新会话各一段。 */
function cachedClient(extra: (client: QueryClient) => void = () => undefined): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['replay-utterances', PREV], [utterance('utt-prev', PREV, PREV_WORDS)]);
  client.setQueryData(['replay-utterances', NEXT], [utterance('utt-next', NEXT, NEXT_WORDS)]);
  extra(client);
  return client;
}

/** 对话页活动流（props 与 ChatPage 同样取自 store；语音段由 hooks 按 store 里的会话身份从缓存取；画布按 ChatPage 同一份切片）。 */
function renderStream(client: QueryClient): string {
  const current = state();
  const canvases = sessionCanvases(useCanvases.getState().canvases, chatCanvasSessionId(current)).map((canvas) => ({
    canvasId: canvas.canvasId,
    title: canvas.title,
    createdAt: canvas.createdAt,
  }));
  // 静态渲染读的是 store 的初始状态（见 helpers/ssrStore）：整份抄过去。不走 seedStore——它会 setState，在订阅回调里会重入
  Object.assign(useInteractionSessionStore.getInitialState(), current);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActivityStream
        transcript={current.transcript}
        delegationEvents={current.delegationEvents}
        settledAfterEnd={current.settledAfterEnd}
        delegationMessages={current.delegationMessages}
        delegations={current.delegations}
        interrupts={current.interrupts}
        canvases={canvases}
        loading={current.awaitingHydrate}
        fill
      />
    </QueryClientProvider>,
  );
}

interface Frame {
  status: string;
  sessionId: string | undefined;
  html: string;
}

/** 从现在起 store 每通知一次记一帧：当时的状态与会话身份 + 活动流渲染结果。 */
function observe(client: QueryClient): { frames: Frame[]; stop(): void } {
  const frames: Frame[] = [];
  const stop = useInteractionSessionStore.subscribe((next) => {
    frames.push({ status: next.status, sessionId: next.session?.sessionId, html: renderStream(client) });
  });
  return { frames, stop };
}

/** 点开始新会话：connect（同步进连接中）→ 麦克风就绪、WS 建好 → WS 连上；新会话的 session.state 还没到。 */
async function startConnecting(): Promise<FakeWebSocket> {
  await state().connect(CONNECT_OPTIONS);
  const socket = FakeWebSocket.last;
  if (socket === undefined) throw new Error('connect 没有建 WebSocket');
  socket.accept();
  return socket;
}

function expectNoPrevious(frames: Frame[]): void {
  // 连接中、WS 连上但 session.state 未到，两段都要被观察到
  expect(new Set(frames.map((frame) => frame.status))).toEqual(new Set(['connecting', 'connected']));
  for (const frame of frames) {
    expect(frame.sessionId).not.toBe(PREV);
    expect(frame.html).not.toContain(PREV_WORDS);
    expect(frame.html).not.toContain('utt-prev');
  }
}

beforeAll(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('navigator', { language: 'zh-CN' });
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});
afterEach(() => {
  state().disconnect();
});

describe('开始新会话的连接阶段：对话页不露上一会话的语音段', () => {
  it('上一会话刚结束（session 还留着）：连接期间每一帧都没有它，新会话的 id 到了照常按新 id 显示', async () => {
    const client = cachedClient();
    // 上一会话：服务端回 session.state（core 号），用户说了一段（定稿带录音段 id），然后正常结束
    const prev = await startConnecting();
    prev.deliver({ type: 'session.state', active: true, muted: false, sessionId: PREV, startedAt: 1_700_000_000_000 });
    prev.deliver({ type: 'transcript.delta', role: 'user', text: PREV_WORDS, utteranceId: 'utt-prev' });
    state().disconnect();
    // 反证：结束后的视图照常展示上一会话（同一套渲染抓得到它）
    expect(state().session).toMatchObject({ sessionId: PREV, active: false });
    expect(renderStream(client)).toContain(PREV_WORDS);

    const watch = observe(client);
    const next = await startConnecting();
    const gap = watch.frames.length;
    next.deliver({ type: 'session.state', active: true, muted: false, sessionId: NEXT, startedAt: 1_700_000_100_000 });
    watch.stop();

    expectNoPrevious(watch.frames.slice(0, gap));
    // 新会话的 id 到了：语音段照常按它取
    expect(watch.frames.at(-1)).toMatchObject({ status: 'connected', sessionId: NEXT });
    expect(watch.frames.at(-1)?.html).toContain(NEXT_WORDS);
  });

  it('刷新回灌的视图（session=null，语音段按 hydrated 的台账号取）：连接期间同样一帧都不露', async () => {
    const wireSessionId = 'interaction-1700000000000-1';
    const client = cachedClient((c) => c.setQueryData(['replay-core-session', wireSessionId], PREV));
    useInteractionSessionStore.setState({
      session: null,
      hydrated: { wireSessionId, coreSessionId: PREV, firstAt: 1_700_000_000_000, lastAt: 1_700_000_060_000 },
    });
    // 反证：回灌视图里那段语音（没有转写认领）作为语音段气泡展示
    expect(renderStream(client)).toContain(PREV_WORDS);

    const watch = observe(client);
    await startConnecting();
    watch.stop();

    expectNoPrevious(watch.frames);
  });
});

const canvas = (canvasId: string, sessionId: string, title: string, createdAt: number): CanvasSpec => ({
  canvasId,
  sessionId,
  title,
  template: { kind: 'custom', code: { html: '<b>x</b>' } },
  data: null,
  dataVersion: 0,
  interactive: false,
  state: 'active',
  createdAt,
  updatedAt: createdAt,
});
const OLDER_CANVAS = '更早会话画的那张图';
const PREV_CANVAS = '上一会话画的那张图';
const NEXT_CANVAS = '新会话画的第一张图';

function expectNoOldCanvases(frames: Frame[]): void {
  expect(new Set(frames.map((frame) => frame.status))).toEqual(new Set(['connecting', 'connected']));
  for (const frame of frames) {
    for (const needle of [OLDER_CANVAS, PREV_CANVAS, 'cv-cv_older', 'cv-cv_prev']) expect(frame.html).not.toContain(needle);
  }
}

describe('开始新会话的连接阶段：对话页不露历史会话的画布（10-10「点新会话先刷出很多之前的内容」）', () => {
  beforeEach(() => {
    // 画布 store 是跨会话全量的（启动时整包拉近况）：更早会话、上一会话、新会话各一张
    useCanvases.setState({
      canvases: [
        canvas('cv_older', 'core-older', OLDER_CANVAS, 1_699_999_000_000),
        canvas('cv_prev', PREV, PREV_CANVAS, 1_700_000_002_000),
        canvas('cv_next', NEXT, NEXT_CANVAS, 1_700_000_102_000),
      ],
    });
  });
  afterEach(() => {
    useCanvases.setState({ canvases: [] });
  });

  it('上一会话刚结束：结束后只见它自己的画布；连接期间一张旧画布都不露；新会话的 id 到了只出它的画布', async () => {
    const client = cachedClient();
    const prev = await startConnecting();
    prev.deliver({ type: 'session.state', active: true, muted: false, sessionId: PREV, startedAt: 1_700_000_000_000 });
    state().disconnect();
    // 反证：结束后的视图里有上一会话的画布、没有更早会话的
    const ended = renderStream(client);
    expect(ended).toContain(PREV_CANVAS);
    expect(ended).not.toContain(OLDER_CANVAS);

    const watch = observe(client);
    const next = await startConnecting();
    const gap = watch.frames.length;
    next.deliver({ type: 'session.state', active: true, muted: false, sessionId: NEXT, startedAt: 1_700_000_100_000 });
    watch.stop();

    expectNoOldCanvases(watch.frames.slice(0, gap));
    const last = watch.frames.at(-1)?.html ?? '';
    expect(last).toContain(NEXT_CANVAS);
    expect(last).not.toContain(PREV_CANVAS);
    expect(last).not.toContain(OLDER_CANVAS);
  });

  it('刷新回灌的视图（session=null，按 hydrated 的 core 号）：空闲时见上一会话的画布，连接期间一张都不露', async () => {
    const client = cachedClient();
    useInteractionSessionStore.setState({
      session: null,
      hydrated: { wireSessionId: 'interaction-1700000000000-1', coreSessionId: PREV, firstAt: 1_700_000_000_000, lastAt: 1_700_000_060_000 },
    });
    expect(renderStream(client)).toContain(PREV_CANVAS);

    const watch = observe(client);
    await startConnecting();
    watch.stop();

    expectNoOldCanvases(watch.frames);
  });
});
