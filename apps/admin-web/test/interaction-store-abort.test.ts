/**
 * 交互会话 store 接线（打断中止线）：用假 WebSocket / 假播放器把服务端帧喂进真 store，验证
 * - 打断后被打断回合的残留 audio.out 不入播放队列、新回合照常（本地打断 + 服务端 interruptedTurn）；
 * - 助手气泡按回合切分、被打断的气泡标「已打断」、残留文字丢弃；transcript.think 不报错不入转写；
 * - delegation.update 合并保留 cancelReason / frontDetached；
 * - applyTaskStatus（管理 WS delegation.event 回写）只改状态、不追加 delegationEvents；
 * - 会话结束对账：仍在跑的委派项按 GET /tasks 回写真实状态（与会话结束后的推送同一套落定规则）。
 * 纯 Node：window / WebSocket / fetch 用桩，utils/audio 整体替换（不碰 AudioContext / 麦克风）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const audio = vi.hoisted(() => ({ played: [] as string[], clearReturns: true }));

vi.mock('../src/utils/audio', () => ({
  PLAYBACK_DEFAULT_SAMPLE_RATE: 24_000,
  MIC_CHUNK_SAMPLES: 2_048,
  MIC_TARGET_SAMPLE_RATE: 16_000,
  sinkSelectionSupported: () => false,
  // 只有放行的块才会被解码入队：解码桩直接记下块标记
  base64ToInt16: (pcm: string) => {
    audio.played.push(pcm);
    return new Int16Array(1);
  },
  int16ToBase64: () => '',
  createMicCapture: async () => ({ readLevel: () => 0, close: () => undefined, label: '', deviceId: undefined }),
  startFrameCapture: () => () => undefined,
  prefersReducedMotion: () => false,
  PcmPlayer: class {
    enqueue(): void {}
    clear(): boolean {
      return audio.clearReturns;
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
  sent: Array<{ type: string; action?: string }> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as { type: string; action?: string });
  }
  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

/** GET /api/v1/tasks 的桩返回（会话结束对账用）。 */
let tasksPayload: unknown[] = [];

type Store = typeof import('../src/store/interactionSession')['useInteractionSessionStore'];
let store: Store;

function push(frame: Record<string, unknown>): void {
  FakeSocket.last?.onmessage?.({ data: JSON.stringify(frame) });
}

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    location: { protocol: 'http:', host: 'test.local', search: '' },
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
  vi.stubGlobal('fetch', async (url: string) => ({
    status: 200,
    json: async () => ({ code: 0, msg: 'ok', data: String(url).endsWith('/tasks') ? tasksPayload : null }),
  }));
  ({ useInteractionSessionStore: store } = await import('../src/store/interactionSession'));
  await store.getState().connect({ muteOnConnect: false, video: false });
  FakeSocket.last?.onopen?.();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('打断：残留音频丢弃 + 气泡标「已打断」', () => {
  it('本地打断：当前回合残留丢弃、气泡标已打断，下一回合正常播放并另起气泡', async () => {
    expect(store.getState().status).toBe('connected');
    push({ type: 'transcript.delta', role: 'assistant', text: '我来查', turn: 1 });
    push({ type: 'audio.out', pcm: 't1-a', turn: 1 });
    push({ type: 'audio.out', pcm: 't1-b', turn: 1 });
    store.getState().interrupt();
    expect(FakeSocket.last?.sent.at(-1)).toEqual({ type: 'control', action: 'interrupt' });
    push({ type: 'audio.out', pcm: 't1-c', turn: 1 });
    push({ type: 'transcript.delta', role: 'assistant', text: '一下天气', turn: 1 });
    push({ type: 'transcript.think', phase: 'delta', text: '想一想' });
    push({ type: 'audio.out', pcm: 't2-a', turn: 2 });
    push({ type: 'transcript.delta', role: 'assistant', text: '好的', turn: 2 });
    expect(audio.played).toEqual(['t1-a', 't1-b', 't2-a']);
    // 被打断回合的残留思考同样丢弃（思考流 store 等下一个 begin）
    const { useThinkStream } = await import('../src/store/thinking');
    expect(useThinkStream.getState().entries.some((entry) => entry.text.includes('想一想'))).toBe(false);
    const transcript = store.getState().transcript;
    expect(transcript.map((entry) => [entry.text, entry.turn, entry.interrupted === true])).toEqual([
      ['我来查', 1, true],
      ['好的', 2, false],
    ]);
    expect(transcript[0]?.closed).toBe(true);
  });

  it('服务端宣告打断（interruptedTurn）：该回合残留丢弃，更大回合照常', () => {
    audio.played.length = 0;
    push({ type: 'session.state', active: true, muted: false, interrupted: true, interruptedTurn: 2 });
    push({ type: 'audio.out', pcm: 't2-b', turn: 2 });
    push({ type: 'audio.out', pcm: 't3-a', turn: 3 });
    expect(audio.played).toEqual(['t3-a']);
    expect(store.getState().transcript.find((entry) => entry.turn === 2)?.interrupted).toBe(true);
  });
});

describe('委派状态：合并 / 旁路回写 / 会话结束对账', () => {
  it('delegation.update 合并：最终 cancelled 帧缺停止字段时保留旧值；delegationEvents 全量追加', () => {
    const before = store.getState().delegationEvents.length;
    push({ type: 'delegation.update', delegationId: 'd1', status: 'running', summary: '查天气', ts: 1 });
    push({ type: 'delegation.update', delegationId: 'd1', status: 'cancelling', summary: '正在停止', cancelReason: 'voice', frontDetached: true, ts: 2 });
    push({ type: 'delegation.update', delegationId: 'd1', status: 'cancelled', summary: '已停止', ts: 3 });
    const item = store.getState().delegations.find((entry) => entry.delegationId === 'd1');
    expect(item).toMatchObject({ status: 'cancelled', summary: '已停止', cancelReason: 'voice', frontDetached: true });
    expect(store.getState().delegationEvents.length).toBe(before + 3);
  });

  it('applyTaskStatus（delegation.event）只改已有项状态，不追加活动流事件、不新增条目', () => {
    push({ type: 'delegation.update', delegationId: 'd2', status: 'running', summary: '订机票', ts: 4 });
    const events = store.getState().delegationEvents;
    const count = store.getState().delegations.length;
    store.getState().applyTaskStatus({ delegationId: 'd2', status: 'waiting_tool' });
    store.getState().applyTaskStatus({ delegationId: 'd2', status: 'cancelling', cancelReason: 'user_stop' });
    store.getState().applyTaskStatus({ delegationId: 'ghost', status: 'done' });
    expect(store.getState().delegations.find((entry) => entry.delegationId === 'd2')).toMatchObject({ status: 'cancelling', cancelReason: 'user_stop', summary: '订机票' });
    expect(store.getState().delegationEvents).toBe(events);
    expect(store.getState().delegations.length).toBe(count);
  });

  it('乐观「正在停止…」不覆盖已到达的终态', () => {
    store.getState().markDelegationCancelling('d1');
    expect(store.getState().delegations.find((entry) => entry.delegationId === 'd1')?.status).toBe('cancelled');
  });

  it('会话结束：仍在 running/cancelling 的项按 GET /tasks 回写真实状态', async () => {
    push({ type: 'delegation.update', delegationId: 'd3', status: 'running', summary: '写周报', ts: 5 });
    tasksPayload = [
      { id: 'd3', status: 'done', request: '写周报', mode: 'default', rounds: 2, createdAt: 1, updatedAt: 9, pendingSends: 0, openPipes: 0 },
      { id: 'd2', status: 'cancelled', cancelReason: 'session_end', request: '订机票', mode: 'default', rounds: 1, createdAt: 1, updatedAt: 9, pendingSends: 0, openPipes: 0 },
    ];
    store.getState().disconnect();
    expect(store.getState().status).toBe('idle');
    await vi.waitFor(() => {
      const byId = new Map(store.getState().delegations.map((entry) => [entry.delegationId, entry]));
      expect(byId.get('d3')?.status).toBe('done');
      // 台账带了停止原因时以台账为准（覆盖本地先记下的 user_stop）
      expect(byId.get('d2')).toMatchObject({ status: 'cancelled', cancelReason: 'session_end' });
    });
    // 与会话结束后的推送同一套落定规则（store/delegationSync）：终态补进全历史（各一条）、记进 settledAfterEnd
    const terminal = store.getState().delegationEvents.filter((event) => ['d2', 'd3'].includes(event.delegationId) && event.status !== 'running' && event.status !== 'cancelling');
    expect(terminal.map((event) => `${event.delegationId}:${event.status}`).sort()).toEqual(['d2:cancelled', 'd3:done']);
    expect(store.getState().settledAfterEnd).toEqual({ d2: true, d3: true });
  });
});
