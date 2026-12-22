/**
 * 交互会话 store 的跟随接线（store.followLive / applyObservedFrame / syncLive；根因与方案见
 * 桌宠 / 对话页同步的设计说明 §4.3）：用假 fetch 当 admin-server（/interaction/live、/wire/events 内存台账），验证
 * - 跟随快照：台账 down 帧按 ordinal 重放过同一个 reducer（上行行 / 媒体秒桶跳过），游标 seq（followCursor()，不在响应式的 followed 里）= 重放到的最大 ordinal，
 *   思考流按台账行重建，hydrated 清空（不再是「上一会话（已结束）」）；
 * - 快照取数期间到的推送帧先缓冲，落地后只排空比快照新的；重复 / 乱序旧帧 / 别的台账会话的帧丢弃；
 * - 增量补帧：服务端 seq 领先一页内 → GET /wire/events?sinceOrdinal 逐行当推送帧应用；
 * - 跟随中管理 WS 的 delegation.event 只改状态、不按「会话已结束」落定；
 * - 服务端宣告自己刚结束的会话（core 号相同）不跟；归属 inactive → 结束跟随；connect 清跟随态。
 * 纯 Node：window / WebSocket / fetch 用桩，utils/audio 整体替换。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WireEventRecord } from '@cpmo/protocol';

vi.mock('../src/utils/audio', () => ({
  PLAYBACK_DEFAULT_SAMPLE_RATE: 24_000,
  MIC_CHUNK_SAMPLES: 2_048,
  MIC_TARGET_SAMPLE_RATE: 16_000,
  sinkSelectionSupported: () => false,
  base64ToInt16: () => new Int16Array(1),
  int16ToBase64: () => '',
  createMicCapture: async () => ({ readLevel: () => 0, close: () => undefined, label: '', deviceId: undefined }),
  startFrameCapture: () => () => undefined,
  prefersReducedMotion: () => false,
  PcmPlayer: class {
    enqueue(): void {}
    clear(): boolean {
      return false;
    }
    close(): void {}
    async setSinkId(): Promise<void> {}
  },
}));

class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(): void {}
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

const T0 = 1_700_000_000_000;
const WIRE = 'interaction-1700000000000-1';

/** 内存台账（服务端口径：up / down 都占 ordinal，媒体帧聚合成 media.summary 行）。 */
const rows: WireEventRecord[] = [];
function addRow(direction: 'up' | 'down', payload: Record<string, unknown>, eventType = payload.type as string): WireEventRecord {
  const row: WireEventRecord = {
    sessionId: WIRE,
    generation: 1,
    ordinal: rows.length + 1,
    direction,
    eventType,
    eventJson: JSON.stringify(payload),
    sizeBytes: 0,
    createdAt: T0 + rows.length * 100,
  };
  rows.push(row);
  return row;
}

/** 服务端此刻的归属（GET /interaction/live 的返回）。 */
let liveState: Record<string, unknown> = { active: false };
/** /wire/events 的闸门：非 null 时取数挂起，等用例放行（模拟快照取数期间推送帧先到）。 */
let eventsGate: Promise<void> | null = null;
let fetchLog: string[] = [];

function listEvents(url: URL): WireEventRecord[] {
  const sessionId = url.searchParams.get('sessionId');
  const direction = url.searchParams.get('direction');
  const eventType = url.searchParams.get('eventType');
  const since = url.searchParams.get('sinceOrdinal');
  const limit = Number(url.searchParams.get('limit') ?? '500');
  return rows
    .filter(
      (row) =>
        row.sessionId === sessionId &&
        (direction === null || row.direction === direction) &&
        (eventType === null || row.eventType === eventType) &&
        (since === null || row.ordinal > Number(since)),
    )
    .slice(0, limit);
}

type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;
let thinkStream: typeof import('../src/store/thinking')['useThinkStream'];

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: 'test.local', hostname: 'test.local', search: '' },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(String(input), 'http://test.local');
    fetchLog.push(url.pathname + url.search);
    let data: unknown = null;
    if (url.pathname === '/api/v1/interaction/live') data = liveState;
    else if (url.pathname === '/api/v1/wire/events') {
      if (eventsGate !== null) await eventsGate;
      data = listEvents(url);
    } else if (url.pathname === '/api/v1/wire/sessions' || url.pathname === '/api/v1/tasks') data = [];
    return { status: 200, json: async () => ({ code: 0, msg: 'ok', data }) };
  });
  ({ useInteractionSessionStore: store } = await import('../src/store/interactionSession'));
  ({ useThinkStream: thinkStream } = await import('../src/store/thinking'));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  fetchLog = [];
});

const frame = (seq: number, body: Record<string, unknown>, sessionId = 'core-1') =>
  ({ wireSessionId: WIRE, sessionId, seq, frame: body }) as Parameters<ReturnType<Store['getState']>['applyObservedFrame']>[0];

describe('跟随别的窗口持有的会话', () => {
  it('快照：台账 down 帧按 ordinal 重放；取数期间到的推送帧缓冲后按 seq 排空；旧帧 / 别的会话的帧丢弃', async () => {
    // 服务端台账（桌宠那条连接）：up 行与媒体秒桶占 ordinal 但不重放
    addRow('up', { type: 'session.start', options: { muteOnConnect: false } }); // 1
    addRow('down', { type: 'session.state', active: true, muted: false, sessionId: 'core-1', startedAt: T0, backendPhase: 'ready' }); // 2
    addRow('down', { type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: T0 + 1_000 }); // 3
    addRow('up', { type: 'media.summary', direction: 'up' }, 'media.summary'); // 4
    addRow('down', { type: 'transcript.delta', role: 'user', text: '今天天气怎么样？', source: 'asr', utteranceId: 'utt-1' }); // 5
    addRow('down', { type: 'transcript.think', phase: 'begin', text: '' }); // 6
    addRow('down', { type: 'transcript.think', phase: 'delta', text: '查天气' }); // 7
    addRow('down', { type: 'transcript.think', phase: 'end', text: '' }); // 8
    addRow('down', { type: 'unit.tick', unitIndex: 2, lane: 'speak', ts: T0 + 2_000 }); // 9
    addRow('down', { type: 'transcript.delta', role: 'assistant', text: '今天晴，', turn: 1 }); // 10
    addRow('down', { type: 'media.summary', direction: 'down' }, 'media.summary'); // 11
    liveState = { active: true, sessionId: 'core-1', startedAt: T0, wireSessionId: WIRE, seq: 10 };

    // 快照取数挂起：这期间服务端又推了两帧（seq 12 / 13），还夹着一帧旧的（seq 5）与别的会话的帧
    let release = (): void => undefined;
    eventsGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const syncing = store.getState().syncLive({ active: true, sessionId: 'core-1', startedAt: T0, wireSessionId: WIRE, seq: 10 });
    await Promise.resolve();
    expect(store.getState().followed).toMatchObject({ wireSessionId: WIRE, sessionId: 'core-1', synced: false });
    expect(store.getState().awaitingHydrate).toBe(true);
    store.getState().applyObservedFrame(frame(12, { type: 'transcript.delta', role: 'assistant', text: '25 度。', turn: 1 }));
    store.getState().applyObservedFrame(frame(5, { type: 'transcript.delta', role: 'user', text: '旧帧不该再进来' }));
    store.getState().applyObservedFrame({ ...frame(13, { type: 'unit.tick', unitIndex: 3, lane: 'listen', ts: T0 + 3_000 }), wireSessionId: 'interaction-other' });
    store.getState().applyObservedFrame(frame(13, { type: 'unit.tick', unitIndex: 3, lane: 'listen', ts: T0 + 3_000 }));
    expect(store.getState().transcript).toEqual([]); // 还没落地：什么都不显示
    release();
    eventsGate = null;
    await syncing;

    const state = store.getState();
    expect(state.followed).toEqual({ wireSessionId: WIRE, sessionId: 'core-1', synced: true });
    expect(state.followCursor()).toEqual({ wireSessionId: WIRE, sessionId: 'core-1', seq: 13, synced: true });
    expect(state.awaitingHydrate).toBe(false);
    expect(state.hydrated).toBeNull();
    expect(state.session).toMatchObject({ sessionId: 'core-1', active: true });
    expect(state.transcript.map((entry) => [entry.role, entry.text, entry.closed === true])).toEqual([
      ['user', '今天天气怎么样？', true],
      ['assistant', '今天晴，25 度。', true], // 快照里的回合 + 缓冲的增量并进同一条，第 3 拍 lane 离开 speak 收口
    ]);
    // 重放条目的时刻 = 台账落账时刻（活动流按原时间排）
    expect(state.transcript[0]?.ts).toBe(rows[4]!.createdAt);
    expect(state.units.map((unit) => unit.unitIndex)).toEqual([1, 2, 3]);
    expect(thinkStream.getState().entries.map((entry) => entry.text)).toEqual(['查天气']);
    // 快照只取了 down 方向一页（上行 / 媒体秒桶跳过是客户端过滤，不另发请求）
    expect(fetchLog.filter((path) => path.startsWith('/api/v1/wire/events'))).toHaveLength(1);
    expect(fetchLog[0]).toContain('direction=down');
  });

  it('推送帧：seq 比本地新才吃、带来 core 会话号；重复帧丢弃', () => {
    const before = store.getState().transcript;
    store.getState().applyObservedFrame(frame(13, { type: 'unit.tick', unitIndex: 3, lane: 'listen', ts: T0 + 3_000 }));
    expect(store.getState().transcript).toBe(before);
    store.getState().applyObservedFrame(frame(14, { type: 'transcript.delta', role: 'user', text: '谢谢', source: 'asr', utteranceId: 'utt-2' }));
    expect(store.getState().followCursor()?.seq).toBe(14);
    expect(store.getState().transcript.at(-1)).toMatchObject({ role: 'user', text: '谢谢' });
  });

  it('resync：服务端 seq 领先一页内 → 增量补帧（sinceOrdinal = 本地 seq）；没领先 → 不取数', async () => {
    // 台账里补上 12–14（推送已到）与新到的 15–16（断线期间漏掉的）
    addRow('down', { type: 'transcript.delta', role: 'assistant', text: '25 度。', turn: 1 }); // 12
    addRow('down', { type: 'unit.tick', unitIndex: 3, lane: 'listen', ts: T0 + 3_000 }); // 13
    addRow('down', { type: 'transcript.delta', role: 'user', text: '谢谢', source: 'asr', utteranceId: 'utt-2' }); // 14
    addRow('down', { type: 'delegation.update', delegationId: 'd1', status: 'running', summary: '查天气', ts: T0 + 4_000 }); // 15
    addRow('down', { type: 'unit.tick', unitIndex: 4, lane: 'tool_call', ts: T0 + 4_000 }); // 16
    await store.getState().syncLive({ active: true, sessionId: 'core-1', wireSessionId: WIRE, seq: 16 });
    expect(fetchLog.filter((path) => path.startsWith('/api/v1/wire/events'))).toEqual([`/api/v1/wire/events?sessionId=${WIRE}&direction=down&sinceOrdinal=14&limit=2000`]);
    const state = store.getState();
    expect(state.followCursor()?.seq).toBe(16);
    expect(state.delegations).toEqual([{ type: 'delegation.update', delegationId: 'd1', status: 'running', summary: '查天气', ts: T0 + 4_000 }]);
    expect(state.units.map((unit) => unit.unitIndex)).toEqual([1, 2, 3, 4]);

    fetchLog = [];
    await store.getState().syncLive({ active: true, sessionId: 'core-1', wireSessionId: WIRE, seq: 16 });
    expect(fetchLog).toEqual([]);
  });

  it('跟随中管理 WS 的 delegation.event 只改状态（会话还在进行，不按「已结束」落定）', () => {
    store.getState().applyTaskStatus({ delegationId: 'd1', status: 'done', ts: T0 + 5_000 });
    expect(store.getState().delegations[0]).toMatchObject({ delegationId: 'd1', status: 'done' });
    expect(store.getState().settledAfterEnd).toEqual({});
    expect(store.getState().delegationEvents).toHaveLength(1);
  });

  it('归属 inactive：结束跟随并回灌终态（这里台账会话列表为空 → 视图留着）；再宣告自己刚结束的会话不跟', async () => {
    liveState = { active: false };
    await store.getState().syncLive({ active: false });
    expect(store.getState().followed).toBeNull();
    expect(fetchLog).toContain('/api/v1/interaction/live');
    expect(store.getState().transcript.length).toBeGreaterThan(0);

    // 自己刚结束的会话（store.session 的 core 号 = 服务端宣告的）：服务端还没收掉归属，不把它当别人的去跟
    fetchLog = [];
    await store.getState().syncLive({ active: true, sessionId: 'core-1', wireSessionId: WIRE, seq: 16 });
    expect(store.getState().followed).toBeNull();
    expect(fetchLog).toEqual([]);
  });

  it('本窗口开始自己的会话：connect 清跟随态与视图', async () => {
    await store.getState().syncLive({ active: true, sessionId: 'core-2', wireSessionId: 'interaction-2', seq: 0 });
    expect(store.getState().followed).toMatchObject({ wireSessionId: 'interaction-2' });
    await store.getState().connect({ muteOnConnect: false, video: false });
    expect(store.getState().status).toBe('connecting');
    expect(store.getState().followed).toBeNull();
    expect(store.getState().transcript).toEqual([]);
    // 持有者不跟随：归属推送到了也不动
    await store.getState().syncLive({ active: true, sessionId: 'core-2', wireSessionId: 'interaction-2', seq: 3 });
    expect(store.getState().followed).toBeNull();
    store.getState().disconnect();
  });
});
