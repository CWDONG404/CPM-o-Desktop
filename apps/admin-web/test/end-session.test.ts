/**
 * 结束会话：「让后台做完 / 停止」二选一怎么落到上行帧与断开。
 * - endSessionPlan（EndSessionModal 的纯决策）：有进行中任务 + 让后台做完 → 一个都不停、keepBackground=true；
 *   有进行中任务 + 停止 → 停掉全部进行中任务、keepBackground=false；没有进行中任务 → 什么都不做；
 * - runningDelegations / isActiveDelegation：进行中 = queued / running（对话页与会话舱「断开」同一口径）；
 * - store.disconnect：断开前先发 session.end（keepBackground 照选择），再关 WS——服务端据此决定委派要不要随会话取消；
 *   无参 disconnect() 与 reconnect() = 不保留后台（与直接断连同义）；连接还没建立就断开则不发帧、照样关；
 * - 结束之后（WS 已关，delegation.update 不会再来）：推送为主、对账兜底，不轮询——
 *   管理 WS delegation.event → store.applyTaskStatus 把进行中的委派推进到 cancelling / 终态（停止原因、前台脱钩照常带上），
 *   终态补进全历史、记进 settledAfterEnd；会话结束时（与管理 WS 重连时）各对账一次 GET /tasks，补齐漏掉的推送；
 *   会话进行中推送只改状态（结论由实时帧带来）；新会话 connect 清空；
 * - 结束之后回灌：回灌的是另一个会话（别的窗口 / 客户端后开的）时清掉上一实时会话的身份，标题取回灌会话自己的；
 *   回灌的就是刚结束的那个会话时照旧保留；侧栏「当前会话」（AppShell.currentSidebarSession）只在进行中才有值；
 *   discardCurrent（视图不是最近会话）在取数前同步清空旧视图；awaitingHydrate 只在视图是等回灌来填的空白时置位
 *   （刚清掉 / 刷新后还没有视图），同一会话照常回灌时不置位（空就是真的空），新连接复位它。
 * 本仓前端测试没有 DOM：麦克风 / 播放器换桩，WebSocket 换假类（按先后记录 send 与 close），window 只摆 store 用到的几样。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { interactionClientMessageSchema, type DelegationUpdateMessage } from '@cpmo/protocol';

// store 与它的依赖在载入时就碰 window（dev 调试口 window.__cpmInteractionStore 等）：载入前摆最小 window（vi.hoisted 先于 import 执行）
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', search: '' },
    addEventListener: noop,
    removeEventListener: noop,
    // VU 电平轮询 / 黑帧维持只登记不真跑：断言只看会话控制帧
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

// 麦克风 / 播放器（getUserMedia、AudioContext）在 node 里没有：换桩，其余导出照旧
vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  return {
    ...actual,
    createMicCapture: vi.fn(async () => ({ readLevel: () => 0, close: () => undefined })),
    PcmPlayer: class {
      enqueue(): void {}
      clear(): void {}
      close(): void {}
    },
  };
});

// 回灌取数（wire 台账 / 委派轨迹 / 任务表 / 录音段）：换成可编程的桩，用例按需喂数据，缺省全空
const hydrateApi = vi.hoisted(() => ({ sessions: [] as unknown[], eventsByType: {} as Record<string, unknown[]> }));
vi.mock('../src/api/wire', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/wire')>()),
  fetchWireSessions: vi.fn(async () => hydrateApi.sessions),
  fetchWireEvents: vi.fn(async ({ eventType }: { eventType?: string }) => hydrateApi.eventsByType[eventType ?? ''] ?? []),
}));
vi.mock('../src/api/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/admin')>()),
  fetchDelegationTraces: vi.fn(async () => []),
  fetchTasks: vi.fn(async () => []),
}));
vi.mock('../src/api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/http')>()),
  apiGet: vi.fn(async () => []),
}));

import { endSessionPlan, isActiveDelegation, runningDelegations } from '../src/components/chat/EndSessionModal';
import { useInteractionSessionStore, type ConnectOptions } from '../src/store/interactionSession';
import { currentSidebarSession } from '../src/layout/AppShell';
import { fetchDelegationTraces, fetchTasks } from '../src/api/admin';
import { useThinkStream } from '../src/store/thinking';
import type { WireEventRecord, WireSessionSummary } from '@cpmo/protocol';
import { delegationTitleOf } from '../src/store/activity';
import { queryClient } from '../src/queryClient';
import type { TaskSummary } from '../src/types/api';

type WireEvent = { kind: 'send'; frame: Record<string, unknown> } | { kind: 'close' };

/** 假 WebSocket：send 与 close 按发生顺序记进同一条时间线（数据帧先于 close 帧 = 服务端先读到 session.end）。 */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState: number = FakeWebSocket.CONNECTING;
  readonly events: WireEvent[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    // 真浏览器未 OPEN 时 send 会抛 InvalidStateError：store 必须自己先判 OPEN
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error(`send while readyState=${this.readyState}`);
    this.events.push({ kind: 'send', frame: JSON.parse(data) as Record<string, unknown> });
  }

  close(): void {
    this.events.push({ kind: 'close' });
    this.readyState = FakeWebSocket.CLOSED;
  }

  /** 服务端接受连接：转 OPEN 并触发 onopen（store 在这里发 session.start）。 */
  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  /** 服务端下行一帧（走 store 的 onmessage 原路）。 */
  deliver(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const CONNECT_OPTIONS: ConnectOptions = { muteOnConnect: false, video: false };

const timeline = (socket: FakeWebSocket): string[] =>
  socket.events.map((event) => (event.kind === 'close' ? 'close' : `send:${String(event.frame.type)}`));

const lastSessionEnd = (socket: FakeWebSocket): Record<string, unknown> | undefined =>
  socket.events.flatMap((event) => (event.kind === 'send' && event.frame.type === 'session.end' ? [event.frame] : [])).at(-1);

/** 建一条会话并让服务端接受，返回该连接的假 socket。 */
async function connectSession(): Promise<FakeWebSocket> {
  await useInteractionSessionStore.getState().connect(CONNECT_OPTIONS);
  const socket = FakeWebSocket.instances.at(-1);
  if (socket === undefined) throw new Error('connect 没有建 WebSocket');
  socket.accept();
  expect(useInteractionSessionStore.getState().status).toBe('connected');
  return socket;
}

const delegation = (delegationId: string, status: DelegationUpdateMessage['status']): DelegationUpdateMessage => ({
  type: 'delegation.update',
  delegationId,
  status,
  summary: `任务 ${delegationId}`,
  ts: 1_700_000_000_000,
});

describe('endSessionPlan：按选择决定结束会话做什么', () => {
  const running = [delegation('d1', 'running'), delegation('d2', 'queued')];

  it('有进行中任务 + 让后台做完：一个都不停，断开时让服务端保留后台（keepBackground=true）', () => {
    expect(endSessionPlan('continue', running)).toEqual({ stopIds: [], keepBackground: true });
  });

  it('有进行中任务 + 停止：停掉全部进行中任务，普通结束（keepBackground=false）', () => {
    expect(endSessionPlan('stop', running)).toEqual({ stopIds: ['d1', 'd2'], keepBackground: false });
  });

  it('没有进行中任务：什么都不停、不保留后台（两种选择结果一样）', () => {
    expect(endSessionPlan('continue', [])).toEqual({ stopIds: [], keepBackground: false });
    expect(endSessionPlan('stop', [])).toEqual({ stopIds: [], keepBackground: false });
  });
});

describe('runningDelegations：进行中 = queued / running', () => {
  it('只挑 queued / running，保持原顺序；done / failed / cancelled 不算', () => {
    const list = [delegation('a', 'done'), delegation('b', 'running'), delegation('c', 'failed'), delegation('d', 'queued'), delegation('e', 'cancelled')];
    expect(runningDelegations(list).map((item) => item.delegationId)).toEqual(['b', 'd']);
    expect(isActiveDelegation({ status: 'queued' })).toBe(true);
    expect(isActiveDelegation({ status: 'cancelled' })).toBe(false);
  });
});

describe('store.disconnect：断开前先发 session.end 告诉服务端结束方式，再关连接', () => {
  beforeAll(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('navigator', { language: 'zh-CN' });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });
  // store 是模块单例：哪条用例中途失败留下了连接，也在这里拆掉，别连累后面的用例
  afterEach(() => {
    useInteractionSessionStore.getState().disconnect();
  });

  it('让后台做完：close 之前的最后一帧是 session.end{keepBackground:true}，且过得了协议校验', async () => {
    const socket = await connectSession();
    expect(socket.url).toBe('ws://127.0.0.1:46173/ws/interaction');

    useInteractionSessionStore.getState().disconnect({ keepBackground: true });

    expect(timeline(socket)).toEqual(['send:session.start', 'send:session.end', 'close']);
    expect(socket.events.slice(-2)).toEqual([{ kind: 'send', frame: { type: 'session.end', keepBackground: true } }, { kind: 'close' }]);
    // 服务端按 interactionClientMessageSchema 收上行：这一帧必须过得了校验，否则会被当坏帧丢掉
    expect(interactionClientMessageSchema.safeParse(lastSessionEnd(socket)).success).toBe(true);
    expect(useInteractionSessionStore.getState().status).toBe('idle');
  });

  it('无参 disconnect()：session.end{keepBackground:false}（与直接断连同义：未完成的任务随会话取消）', async () => {
    const socket = await connectSession();

    useInteractionSessionStore.getState().disconnect();

    expect(timeline(socket)).toEqual(['send:session.start', 'send:session.end', 'close']);
    expect(socket.events.slice(-2)).toEqual([{ kind: 'send', frame: { type: 'session.end', keepBackground: false } }, { kind: 'close' }]);
    expect(useInteractionSessionStore.getState().status).toBe('idle');
  });

  it('reconnect()：旧连接按不保留后台结束（keepBackground:false）后再建新连接', async () => {
    const first = await connectSession();

    await useInteractionSessionStore.getState().reconnect(CONNECT_OPTIONS);

    expect(timeline(first)).toEqual(['send:session.start', 'send:session.end', 'close']);
    expect(lastSessionEnd(first)).toEqual({ type: 'session.end', keepBackground: false });
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.instances[1]!;
    second.accept();
    useInteractionSessionStore.getState().disconnect({ keepBackground: true });
    expect(timeline(second)).toEqual(['send:session.start', 'send:session.end', 'close']);
    expect(lastSessionEnd(second)).toEqual({ type: 'session.end', keepBackground: true });
  });

  it('连接还没建立（未 OPEN）就断开：不发任何帧（send 只在 OPEN 时发），照样关连接', async () => {
    await useInteractionSessionStore.getState().connect(CONNECT_OPTIONS);
    const socket = FakeWebSocket.instances.at(-1)!;
    expect(useInteractionSessionStore.getState().status).toBe('connecting');

    useInteractionSessionStore.getState().disconnect({ keepBackground: true });

    expect(timeline(socket)).toEqual(['close']);
    expect(useInteractionSessionStore.getState().status).toBe('idle');
  });
});

describe('结束会话之后：推送为主（delegation.event → applyTaskStatus）、对账兜底（GET /tasks），不轮询', () => {
  const task = (id: string, status: TaskSummary['status'], extra: Partial<TaskSummary> = {}): TaskSummary => ({
    id,
    request: `任务 ${id}`,
    mode: 'default',
    status,
    rounds: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    pendingSends: 0,
    openPipes: 0,
    ...extra,
  });
  const state = () => useInteractionSessionStore.getState();
  const item = (id: string) => state().delegations.find((entry) => entry.delegationId === id);
  const fetchTasksMock = vi.mocked(fetchTasks);

  beforeAll(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('navigator', { language: 'zh-CN' });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    FakeWebSocket.instances = [];
    fetchTasksMock.mockClear();
    fetchTasksMock.mockImplementation(async () => []);
  });
  afterEach(() => {
    state().disconnect();
    fetchTasksMock.mockImplementation(async () => []);
  });

  it('让后台做完 → 任务在服务端跑完：推送把进行中的委派换成终态、补进全历史、记进 settledAfterEnd；重复推送幂等', async () => {
    const socket = await connectSession();
    socket.deliver(delegation('d1', 'running'));
    socket.deliver(delegation('d2', 'running'));
    expect(runningDelegations(state().delegations)).toHaveLength(2);

    state().disconnect({ keepBackground: true });
    expect(state().status).toBe('idle');
    // 会话结束时对账一次（任务表里两件都还在跑：什么都不变）
    await vi.waitFor(() => expect(fetchTasksMock).toHaveBeenCalledTimes(1));

    // 还在跑（工具轮）：什么都不变（引用都不换，不触发重渲染）
    const before = state().delegations;
    state().applyTaskStatus({ delegationId: 'd1', status: 'waiting_tool', ts: 1_700_000_030_000 });
    expect(state().delegations).toBe(before);

    state().applyTaskStatus({ delegationId: 'd1', status: 'done', summary: '查到了', ts: 1_700_000_060_000 });
    expect(item('d1')).toMatchObject({ status: 'done', summary: '查到了', ts: 1_700_000_060_000 });
    expect(state().delegationEvents.at(-1)).toMatchObject({ delegationId: 'd1', status: 'done' });
    expect(state().settledAfterEnd).toEqual({ d1: true });
    // 任务卡标题仍是任务原话（最新态的摘要已换成结论）
    expect(delegationTitleOf(state().delegationEvents, 'd1')).toBe('任务 d1');
    // 同一终态再推一次（重复帧 / 重连对账）：不再追加
    state().applyTaskStatus({ delegationId: 'd1', status: 'done', summary: '查到了', ts: 1_700_000_060_000 });
    expect(state().delegationEvents.filter((event) => event.delegationId === 'd1' && event.status === 'done')).toHaveLength(1);

    state().applyTaskStatus({ delegationId: 'd2', status: 'failed', summary: '模型请求超时', ts: 1_700_000_065_000 });
    expect(state().delegations.map((entry) => entry.status).sort()).toEqual(['done', 'failed']);
    expect(state().settledAfterEnd).toEqual({ d1: true, d2: true });
    // 推送驱动，不轮询：会话结束那次之后再没取过任务表
    expect(fetchTasksMock).toHaveBeenCalledTimes(1);
  });

  it('会话结束后在任务页停掉：cancelling 的停止原因 / 前台脱钩照常显示，落 cancelled 后原因保留；迟到的旧帧不倒退', async () => {
    const socket = await connectSession();
    socket.deliver(delegation('d1', 'running'));
    state().disconnect({ keepBackground: true });

    state().applyTaskStatus({ delegationId: 'd1', status: 'cancelling', cancelReason: 'user_stop', frontDetached: true, ts: 1_700_000_050_000 });
    // 进行中的前进只换状态与停止字段：摘要仍是原话、ts 仍是起点（任务卡计时不跳），还不算落定
    expect(item('d1')).toMatchObject({ status: 'cancelling', cancelReason: 'user_stop', frontDetached: true, summary: '任务 d1', ts: 1_700_000_000_000 });
    expect(state().settledAfterEnd).toEqual({});

    // 终态帧不带停止字段：保留 cancelling 时的原因与前台脱钩
    state().applyTaskStatus({ delegationId: 'd1', status: 'cancelled', summary: '任务已被用户取消', ts: 1_700_000_070_000 });
    expect(item('d1')).toMatchObject({ status: 'cancelled', cancelReason: 'user_stop', frontDetached: true, summary: '任务已被用户取消', ts: 1_700_000_070_000 });
    expect(state().delegationEvents.at(-1)).toMatchObject({ delegationId: 'd1', status: 'cancelled', cancelReason: 'user_stop' });
    expect(state().settledAfterEnd).toEqual({ d1: true });

    state().applyTaskStatus({ delegationId: 'd1', status: 'running' });
    expect(item('d1')?.status).toBe('cancelled');
  });

  it('停止（默认结束）：会话结束时对账一次任务表，随会话停止的委派落 cancelled(session_end)，原因随卡片显示', async () => {
    fetchTasksMock.mockImplementation(async () => [task('d1', 'cancelled', { cancelReason: 'session_end', error: '会话结束，任务已停止' })]);
    const socket = await connectSession();
    socket.deliver(delegation('d1', 'running'));

    state().disconnect();

    await vi.waitFor(() => expect(item('d1')?.status).toBe('cancelled'));
    expect(item('d1')).toMatchObject({ cancelReason: 'session_end', summary: '会话结束，任务已停止', ts: 1_700_000_060_000 });
    expect(state().delegationEvents.at(-1)).toMatchObject({ delegationId: 'd1', status: 'cancelled', cancelReason: 'session_end' });
    expect(state().settledAfterEnd).toEqual({ d1: true });
    // 随后到的同一终态推送：幂等，也不触发再取任务表
    state().applyTaskStatus({ delegationId: 'd1', status: 'cancelled', cancelReason: 'session_end', summary: '会话结束，任务已停止', ts: 1_700_000_060_000 });
    expect(state().delegationEvents.filter((event) => event.delegationId === 'd1' && event.status === 'cancelled')).toHaveLength(1);
    expect(fetchTasksMock).toHaveBeenCalledTimes(1);
  });

  it('管理 WS 重连对账：断线期间漏掉的推送由任务表补齐（与推送同一套落定规则）', async () => {
    const socket = await connectSession();
    socket.deliver(delegation('d1', 'running'));
    state().disconnect({ keepBackground: true });
    await vi.waitFor(() => expect(fetchTasksMock).toHaveBeenCalledTimes(1));

    fetchTasksMock.mockImplementation(async () => [task('d1', 'done', { result: '断线期间做完了', frontDetached: true })]);
    await state().reconcileDelegationStatus();

    expect(item('d1')).toMatchObject({ status: 'done', summary: '断线期间做完了', frontDetached: true });
    expect(state().settledAfterEnd).toEqual({ d1: true });
    // 都落定了：再对账不取数（只对 queued / running / cancelling 的委派取任务表）
    await state().reconcileDelegationStatus();
    expect(fetchTasksMock).toHaveBeenCalledTimes(2);
  });

  it('落了终态就让轨迹缓存失效（任务卡耗时 / 分段条随之换终态，窗口在后台也一样）；没变化不失效', async () => {
    const socket = await connectSession();
    socket.deliver(delegation('d1', 'running'));
    state().disconnect({ keepBackground: true });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const traceInvalidations = (): number =>
      invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(['metrics', 'delegations'])).length;
    try {
      state().applyTaskStatus({ delegationId: 'd1', status: 'running' });
      expect(traceInvalidations()).toBe(0);
      state().applyTaskStatus({ delegationId: 'd1', status: 'done', summary: '查到了', ts: 1_700_000_060_000 });
      expect(traceInvalidations()).toBe(1);
      state().applyTaskStatus({ delegationId: 'd1', status: 'done', summary: '查到了', ts: 1_700_000_060_000 }); // 已对齐过：不再失效
      expect(traceInvalidations()).toBe(1);
    } finally {
      invalidate.mockRestore();
    }
  });

  it('会话进行中：推送只改状态，不补全历史、不记 settledAfterEnd（结论由实时 delegation.update 带来）', async () => {
    const socket = await connectSession();
    socket.deliver(delegation('d1', 'running'));
    const events = state().delegationEvents;

    state().applyTaskStatus({ delegationId: 'd1', status: 'done', summary: '查到了', ts: 1_700_000_060_000 });

    expect(item('d1')).toMatchObject({ status: 'done', summary: '任务 d1' });
    expect(state().delegationEvents).toBe(events);
    expect(state().settledAfterEnd).toEqual({});
  });

  it('新会话 connect：上一会话对齐出的委派与 settledAfterEnd 一并清空', async () => {
    const socket = await connectSession();
    socket.deliver(delegation('d1', 'running'));
    state().disconnect({ keepBackground: true });
    state().applyTaskStatus({ delegationId: 'd1', status: 'done', summary: '查到了', ts: 1_700_000_060_000 });
    expect(state().settledAfterEnd).toEqual({ d1: true });

    await connectSession();

    expect(state().delegations).toEqual([]);
    expect(state().delegationEvents).toEqual([]);
    expect(state().settledAfterEnd).toEqual({});
  });
});

describe('结束会话之后回灌：不把上一实时会话的身份混进回灌的会话', () => {
  const state = () => useInteractionSessionStore.getState();
  const WIRE_SESSION = 'interaction-1700000100000-2';
  const wireSession: WireSessionSummary = {
    sessionId: WIRE_SESSION,
    generations: 1,
    eventCount: 1,
    upCount: 0,
    downCount: 1,
    totalBytes: 0,
    firstAt: 1_700_000_100_000,
    lastAt: 1_700_000_160_000,
  };
  /** 台账里最近一个交互会话 = 一条 session.state（core 号 + 标题）。 */
  const serveLatestWireSession = (coreSessionId: string, title: string): void => {
    const record: WireEventRecord = {
      sessionId: WIRE_SESSION,
      generation: 1,
      ordinal: 1,
      direction: 'down',
      eventType: 'session.state',
      eventJson: JSON.stringify({ type: 'session.state', active: true, muted: false, sessionId: coreSessionId, title }),
      sizeBytes: 0,
      createdAt: 1_700_000_100_001,
    };
    hydrateApi.sessions = [wireSession];
    hydrateApi.eventsByType = { 'session.state': [record] };
  };
  /** 浏览器里起一个会话（服务端回 session.state 带 core 号与标题）再正常结束。 */
  const endLiveSession = async (sessionId: string, title: string): Promise<void> => {
    const socket = await connectSession();
    socket.deliver({ type: 'session.state', active: true, muted: false, sessionId, title, startedAt: 1_700_000_000_000 });
    expect(currentSidebarSession(state().status, state().session)?.sessionId).toBe(sessionId); // 进行中：侧栏把它当「当前会话」
    state().disconnect();
  };

  beforeAll(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('navigator', { language: 'zh-CN' });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });
  afterEach(() => {
    state().disconnect();
    hydrateApi.sessions = [];
    hydrateApi.eventsByType = {};
  });

  it('回灌的是另一个会话：清掉上一实时会话的身份，标题用回灌会话自己的', async () => {
    await endLiveSession('core-A', 'A 会话');
    // 结束后 store 还留着上一会话（同一会话留在页面上的视图要用），但它已不是「当前会话」
    expect(state().session).toMatchObject({ sessionId: 'core-A', title: 'A 会话', active: false });
    expect(currentSidebarSession(state().status, state().session)).toBeNull();

    serveLatestWireSession('core-B', 'B 会话');
    await state().hydrateFromServer();

    // 头部标题 / 画布归属 / 回放语音段都按 session 取：清掉就不会再串到 A
    expect(state().session).toBeNull();
    expect(state().hydrated).toMatchObject({ wireSessionId: WIRE_SESSION, coreSessionId: 'core-B', title: 'B 会话' });
  });

  it('discardCurrent：取数前同步清空旧视图（上一会话的内容一帧都不出），取完换成回灌的会话', async () => {
    await endLiveSession('core-A', 'A 会话');
    serveLatestWireSession('core-B', 'B 会话');
    useThinkStream.getState().replace([{ id: 1, ts: 1_700_000_000_500, text: 'A 会话里的思考', open: false }]);

    const pending = state().hydrateFromServer({ discardCurrent: true });
    // 还没等任何取数：旧视图已清空、标记取数中（对话页在 layout effect 里调，浏览器绘制前就是这个样子）
    expect(state().session).toBeNull();
    expect(state().transcript).toEqual([]);
    expect(state().delegations).toEqual([]);
    expect(state().hydrated).toBeNull();
    expect(state().awaitingHydrate).toBe(true);
    // 思考折叠块在独立 store（store/thinking）：同样一并清空
    expect(useThinkStream.getState().entries).toEqual([]);

    await pending;
    expect(state().awaitingHydrate).toBe(false);
    expect(state().hydrated).toMatchObject({ coreSessionId: 'core-B', title: 'B 会话' });
  });

  it('不带 discardCurrent（同一会话）：取数期间旧视图照常显示，不置等待标记（会话本来没有后台任务时右栏照常说「还没有」）', async () => {
    await endLiveSession('core-A', 'A 会话');
    serveLatestWireSession('core-A', 'A 会话');

    useThinkStream.getState().replace([{ id: 1, ts: 1_700_000_000_500, text: 'A 会话里的思考', open: false }]);
    const pending = state().hydrateFromServer();
    expect(state().session).toMatchObject({ sessionId: 'core-A', title: 'A 会话' });
    expect(state().awaitingHydrate).toBe(false);
    expect(useThinkStream.getState().entries).toHaveLength(1); // 同一会话：取数期间思考块照常显示

    await pending;
    expect(state().awaitingHydrate).toBe(false);
    expect(state().session).toMatchObject({ sessionId: 'core-A' });
  });

  it('刷新后还没有任何会话视图：取数期间置等待标记（不先闪一下「还没有会话活动」），取完复位', async () => {
    useInteractionSessionStore.setState({ session: null, hydrated: null }); // 等同刷新页面后的初始 store
    serveLatestWireSession('core-B', 'B 会话');

    const pending = state().hydrateFromServer();
    expect(state().awaitingHydrate).toBe(true);

    await pending;
    expect(state().awaitingHydrate).toBe(false);
    expect(state().hydrated).toMatchObject({ coreSessionId: 'core-B' });
  });

  it('回灌取数期间到的推送不丢：回灌落定后仍有进行中的委派，按任务表再对账一次（推送为主、对账兜底）', async () => {
    const tasksMock = vi.mocked(fetchTasks);
    tasksMock.mockClear();
    const row = (status: TaskSummary['status'], extra: Partial<TaskSummary> = {}): TaskSummary => ({
      id: 'd9',
      request: '整理会议纪要',
      mode: 'default',
      status,
      rounds: 1,
      createdAt: 1_700_000_100_000,
      updatedAt: 1_700_000_170_000,
      sessionId: 'core-B',
      pendingSends: 0,
      openPipes: 0,
      ...extra,
    });
    vi.mocked(fetchDelegationTraces).mockImplementationOnce(async () => [
      { delegationId: 'd9', sessionId: 'core-B', startedAt: 1_700_000_100_000, segments: [] },
    ]);
    // 回灌取任务表时 d9 还在跑；取数期间它做完了——这条推送落在还没有 d9 的视图上，回灌的 set 又用旧快照
    tasksMock
      .mockImplementationOnce(async () => [row('running')])
      .mockImplementationOnce(async () => [row('done', { result: '纪要整理好了' })]);
    useInteractionSessionStore.setState({ session: null, hydrated: null });
    serveLatestWireSession('core-B', 'B 会话');

    const pending = state().hydrateFromServer();
    state().applyTaskStatus({ delegationId: 'd9', status: 'done', summary: '纪要整理好了', ts: 1_700_000_170_000 });
    await pending;

    await vi.waitFor(() => expect(state().delegations.find((item) => item.delegationId === 'd9')?.status).toBe('done'));
    expect(state().delegations.find((item) => item.delegationId === 'd9')).toMatchObject({ summary: '纪要整理好了', ts: 1_700_000_170_000 });
    expect(state().delegationEvents.at(-1)).toMatchObject({ delegationId: 'd9', status: 'done' });
    expect(state().settledAfterEnd).toEqual({ d9: true });
    expect(tasksMock).toHaveBeenCalledTimes(2); // 回灌一次 + 落定后对账一次，不轮询
  });

  it('回灌出的委派都已落定：不再多取一次任务表', async () => {
    const tasksMock = vi.mocked(fetchTasks);
    tasksMock.mockClear();
    vi.mocked(fetchDelegationTraces).mockImplementationOnce(async () => [
      { delegationId: 'd8', sessionId: 'core-B', startedAt: 1_700_000_100_000, segments: [] },
    ]);
    tasksMock.mockImplementationOnce(async () => [
      {
        id: 'd8',
        request: '查天气',
        mode: 'default',
        status: 'done',
        result: '晴',
        rounds: 1,
        createdAt: 1_700_000_100_000,
        updatedAt: 1_700_000_150_000,
        sessionId: 'core-B',
        pendingSends: 0,
        openPipes: 0,
      },
    ]);
    useInteractionSessionStore.setState({ session: null, hydrated: null });
    serveLatestWireSession('core-B', 'B 会话');

    await state().hydrateFromServer();

    expect(state().delegations.map((item) => item.status)).toEqual(['done']);
    expect(tasksMock).toHaveBeenCalledTimes(1);
  });

  it('回灌途中开了新会话：connect 复位等待标记，被顶掉的那次回灌收尾时不再改它', async () => {
    serveLatestWireSession('core-B', 'B 会话');
    const pending = state().hydrateFromServer({ discardCurrent: true });
    expect(state().awaitingHydrate).toBe(true);

    await state().connect(CONNECT_OPTIONS);
    expect(state().awaitingHydrate).toBe(false);
    await pending;
    expect(state().awaitingHydrate).toBe(false);
    expect(state().hydrated).toBeNull(); // 被顶掉的回灌结果作废
  });

  it('回灌的就是刚结束的那个会话：session 照旧保留', async () => {
    await endLiveSession('core-A', 'A 会话');

    serveLatestWireSession('core-A', 'A 会话');
    await state().hydrateFromServer();

    expect(state().session).toMatchObject({ sessionId: 'core-A', title: 'A 会话', active: false });
    expect(state().hydrated).toMatchObject({ coreSessionId: 'core-A', title: 'A 会话' });
  });

  it('前台委派动作：实时帧进 store（同一调用只留一条），回灌按台账 delegation.action 行重建，新会话 connect 清空', async () => {
    const socket = await connectSession();
    socket.deliver({ type: 'session.state', active: true, muted: false, sessionId: 'core-A', startedAt: 1_700_000_000_000 });
    const frame = { type: 'delegation.action', toolCallId: 'tc_2', action: 'append', delegationId: 'task_1', title: '查天气', text: '改成上海', ts: 1_700_000_001_000 };
    socket.deliver(frame);
    socket.deliver(frame);
    expect(state().delegationActions).toEqual([frame]);
    state().disconnect();

    serveLatestWireSession('core-A', 'A 会话');
    const row = (ordinal: number, payload: Record<string, unknown>): WireEventRecord => ({ sessionId: WIRE_SESSION, generation: 1, ordinal, direction: 'down', eventType: 'delegation.action', eventJson: JSON.stringify(payload), sizeBytes: 0, createdAt: 1_700_000_100_000 + ordinal });
    const query = { type: 'delegation.action', toolCallId: 'tc_3', action: 'query', delegationId: 'task_1', count: 1, reply: '还在办：第2轮', ts: 1_700_000_002_000 };
    hydrateApi.eventsByType = { ...hydrateApi.eventsByType, 'delegation.action': [row(2, frame), row(3, query), row(4, { type: 'delegation.action', action: 'teleport', ts: 1 })] };
    await state().hydrateFromServer();
    expect(state().delegationActions).toEqual([frame, query]);

    await connectSession();
    expect(state().delegationActions).toEqual([]);
  });
});
