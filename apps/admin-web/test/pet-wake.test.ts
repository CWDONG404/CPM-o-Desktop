/**
 * 桌宠「喊名字开始对话」（src/pet/wake.ts；契约 docs/desktop-pet.md §11）：
 * - 与 @cpmo/protocol 一致：通道路径与两种下行帧型（前端写死的镜像，防漂移）；
 * - 武装条件 shouldArmWake：开关开 + 桌宠可见 + 本页没有会话 + 别处也没有语音会话，缺一不可；
 * - WakeListener：先连通道、服务端 armed=true 才开麦克风；PCM16 原字节作二进制帧上行；armed=false 不开麦克风、按原因隔一阵重试；
 *   武装中被打回（session_active）/ 通道断开 → 放掉麦克风再重试；麦克风权限被拒不自动重试；
 *   听到唤醒词 → 先放掉麦克风与通道再回调（会话要开同一个麦克风）；冷却期内第二次唤醒不认；还想武装就冷却后重连；
 *   开麦克风途中解除武装 → 开好立即关掉；
 * - bindWakeArming + 真会话 store：status 离开 idle 的同一拍（store set 内同步）就解除武装、放掉麦克风；回到 idle 重新武装；
 * - 状态条附注 wakeChipLabel：武装中 / 引擎没在跑 / 没有麦克风权限各有一句，其余照常；
 * - 裸采集约束 micConstraints(raw)：回声消除 / 降噪 / 自动增益全关（指定设备仍 exact）；缺省（会话上行）不变。
 * 本仓前端测试没有 DOM：store 依赖载入时碰 window / localStorage，载入前摆最小桩。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as protocol from '@cpmo/protocol';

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
    location: { protocol: 'http:', host: '127.0.0.1:46173', search: '' },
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

import { zhCN } from '../src/i18n/messages/zh-CN';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { micConstraints } from '../src/utils/audio';
import {
  PERCEPTION_MSG_READY,
  PERCEPTION_MSG_WAKE,
  PERCEPTION_WS_PATH,
  WakeListener,
  bindWakeArming,
  parseFeedFrame,
  shouldArmWake,
  wakeChipLabel,
  type WakeMic,
  type WakeSocket,
  type WakeState,
} from '../src/pet/wake';

// ─── 替身 ────────────────────────────────────────────────────

class FakeSocket implements WakeSocket {
  binaryType = 'blob';
  readyState = 1;
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: number[][] = [];
  closed = false;
  send(data: ArrayBufferView): void {
    this.sent.push(Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  serverSend(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  serverClose(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }
}

class FakeMic implements WakeMic {
  closed = false;
  constructor(readonly emit: (pcm16: Int16Array) => void) {}
  close(): void {
    this.closed = true;
  }
}

interface Rig {
  listener: WakeListener;
  sockets: FakeSocket[];
  mics: FakeMic[];
  wakes: string[];
  states: WakeState[];
  timers: Array<{ fn: () => void; ms: number }>;
  /** 下一次开麦克风的行为：resolve（缺省）/ 抛出给定错误 / 挂起（手动 resolve）。 */
  micMode: { kind: 'resolve' } | { kind: 'reject'; error: unknown } | { kind: 'hold' };
  /** 挂起中的开麦克风（micMode=hold 时）。 */
  pendingMic: (() => void) | undefined;
  clock: { now: number };
  fireTimers(): void;
  lastSocket(): FakeSocket;
}

function rig(onWake?: (keyword: string, rig: Rig) => void): Rig {
  const state: Rig = {
    sockets: [],
    mics: [],
    wakes: [],
    states: [],
    timers: [],
    micMode: { kind: 'resolve' },
    pendingMic: undefined,
    clock: { now: 1_000_000 },
    fireTimers() {
      const due = state.timers.splice(0);
      for (const timer of due) timer.fn();
    },
    lastSocket() {
      const socket = state.sockets.at(-1);
      if (socket === undefined) throw new Error('还没建过通道');
      return socket;
    },
    listener: undefined as unknown as WakeListener,
  };
  state.listener = new WakeListener({
    onWake: (keyword) => {
      state.wakes.push(keyword);
      onWake?.(keyword, state);
    },
    onState: (next) => state.states.push(next),
    createSocket: () => {
      const socket = new FakeSocket();
      state.sockets.push(socket);
      return socket;
    },
    openMic: (onChunk) => {
      const mode = state.micMode;
      if (mode.kind === 'reject') return Promise.reject(mode.error);
      const make = (): FakeMic => {
        const mic = new FakeMic(onChunk);
        state.mics.push(mic);
        return mic;
      };
      if (mode.kind === 'hold') {
        return new Promise<WakeMic>((resolve) => {
          state.pendingMic = () => resolve(make());
        });
      }
      return Promise.resolve(make());
    },
    now: () => state.clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, ms };
      state.timers.push(timer);
      return timer;
    },
    clearTimer: (id) => {
      const index = state.timers.indexOf(id as { fn: () => void; ms: number });
      if (index >= 0) state.timers.splice(index, 1);
    },
  });
  return state;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const READY = { type: 'perception.ready', armed: true };

// ─── 用例 ────────────────────────────────────────────────────

describe('与 @cpmo/protocol 一致', () => {
  it('通道路径与下行帧型', () => {
    expect(PERCEPTION_WS_PATH).toBe(protocol.PERCEPTION_WS_PATH);
    expect(PERCEPTION_MSG_READY).toBe(protocol.perceptionFeedReadyMessageSchema.shape.type.value);
    expect(PERCEPTION_MSG_WAKE).toBe(protocol.perceptionFeedWakeMessageSchema.shape.type.value);
  });

  it('parseFeedFrame：两种帧认得出，其余（坏 JSON / 二进制 / 别的帧型）返回 undefined', () => {
    expect(parseFeedFrame(JSON.stringify({ type: 'perception.ready', armed: false, reason: 'feed_taken' }))).toEqual({
      type: 'perception.ready',
      armed: false,
      reason: 'feed_taken',
    });
    expect(parseFeedFrame(JSON.stringify({ type: 'perception.wake', keyword: '小助手', ts: 5 }))).toEqual({ type: 'perception.wake', keyword: '小助手', ts: 5 });
    for (const bad of ['{', JSON.stringify({ type: 'hello' }), JSON.stringify({ type: 'perception.ready' }), new ArrayBuffer(2), undefined]) {
      expect(parseFeedFrame(bad)).toBeUndefined();
    }
  });
});

describe('shouldArmWake', () => {
  const on = { enabled: true, petVisible: true, liveActive: false };
  it('开关开 + 桌宠可见 + 本页没有会话 + 别处也没有语音会话 → 武装', () => {
    expect(shouldArmWake(on, 'idle')).toBe(true);
  });
  it('缺一不可', () => {
    expect(shouldArmWake({ ...on, enabled: false }, 'idle')).toBe(false);
    expect(shouldArmWake({ ...on, petVisible: false }, 'idle')).toBe(false);
    expect(shouldArmWake({ ...on, liveActive: true }, 'idle')).toBe(false);
    expect(shouldArmWake(on, 'connecting')).toBe(false);
    expect(shouldArmWake(on, 'connected')).toBe(false);
  });
});

describe('WakeListener', () => {
  it('先连通道，armed=true 才开麦克风；PCM16 原字节作二进制帧上行；解除武装同步放掉', async () => {
    const r = rig();
    r.listener.arm();
    r.listener.arm(); // 幂等
    expect(r.sockets).toHaveLength(1);
    expect(r.lastSocket().binaryType).toBe('arraybuffer');
    expect(r.mics).toHaveLength(0);
    expect(r.listener.state).toEqual({ kind: 'connecting' });

    r.lastSocket().serverSend(READY);
    await flush();
    expect(r.mics).toHaveLength(1);
    expect(r.listener.state).toEqual({ kind: 'armed' });

    r.mics[0]?.emit(Int16Array.from([1, -2]));
    expect(r.lastSocket().sent).toEqual([[1, 0, 0xfe, 0xff]]);
    // 积压过多时丢块
    r.lastSocket().bufferedAmount = 10 * 1024 * 1024;
    r.mics[0]?.emit(Int16Array.from([3]));
    expect(r.lastSocket().sent).toHaveLength(1);

    r.listener.disarm();
    expect(r.mics[0]?.closed).toBe(true);
    expect(r.lastSocket().closed).toBe(true);
    expect(r.listener.state).toEqual({ kind: 'off' });
    expect(r.timers).toHaveLength(0);
  });

  it('armed=false：不开麦克风，按原因进等待并隔一阵重试', async () => {
    const r = rig();
    r.listener.arm();
    r.lastSocket().serverSend({ type: 'perception.ready', armed: false, reason: 'kws_not_running' });
    await flush();
    expect(r.mics).toHaveLength(0);
    expect(r.lastSocket().closed).toBe(true);
    expect(r.listener.state).toEqual({ kind: 'waiting', reason: 'kws_not_running' });
    expect(r.timers).toHaveLength(1);
    // 服务端随后的关闭不重复处理
    r.lastSocket().serverClose();
    expect(r.timers).toHaveLength(1);
    r.fireTimers();
    expect(r.sockets).toHaveLength(2);
    expect(r.listener.state).toEqual({ kind: 'connecting' });
  });

  it('武装中被打回（有会话开始了）/ 通道断开：先放掉麦克风再等重试', async () => {
    const r = rig();
    r.listener.arm();
    r.lastSocket().serverSend(READY);
    await flush();
    r.lastSocket().serverSend({ type: 'perception.ready', armed: false, reason: 'session_active' });
    expect(r.mics[0]?.closed).toBe(true);
    expect(r.listener.state).toEqual({ kind: 'waiting', reason: 'session_active' });
    r.fireTimers();
    r.lastSocket().serverSend(READY);
    await flush();
    expect(r.listener.state).toEqual({ kind: 'armed' });
    r.lastSocket().serverClose();
    expect(r.mics[1]?.closed).toBe(true);
    expect(r.listener.state).toEqual({ kind: 'waiting', reason: 'disconnected' });
    expect(r.timers).toHaveLength(1);
  });

  it('麦克风权限被拒：mic_denied、放掉通道、不自动重试；打不开（别的原因）→ mic_failed 会重试', async () => {
    const denied = rig();
    denied.micMode = { kind: 'reject', error: Object.assign(new Error('denied'), { name: 'NotAllowedError' }) };
    denied.listener.arm();
    denied.lastSocket().serverSend(READY);
    await flush();
    expect(denied.listener.state).toEqual({ kind: 'waiting', reason: 'mic_denied' });
    expect(denied.lastSocket().closed).toBe(true);
    expect(denied.timers).toHaveLength(0);

    const failed = rig();
    failed.micMode = { kind: 'reject', error: Object.assign(new Error('busy'), { name: 'NotReadableError' }) };
    failed.listener.arm();
    failed.lastSocket().serverSend(READY);
    await flush();
    expect(failed.listener.state).toEqual({ kind: 'waiting', reason: 'mic_failed' });
    expect(failed.timers).toHaveLength(1);
  });

  it('听到唤醒词：先放掉麦克风与通道再回调；冷却期内第二次不认；还想武装就冷却后重连', async () => {
    const r = rig((_keyword, current) => {
      // 回调时麦克风已经放掉（会话马上要开同一个麦克风）
      expect(current.mics.at(-1)?.closed).toBe(true);
      expect(current.lastSocket().closed).toBe(true);
    });
    r.listener.arm();
    r.lastSocket().serverSend(READY);
    await flush();
    r.lastSocket().serverSend({ type: 'perception.wake', keyword: '小助手', ts: 1 });
    expect(r.wakes).toEqual(['小助手']);
    expect(r.listener.state).toEqual({ kind: 'off' });
    expect(r.timers.map((timer) => timer.ms)).toEqual([4_000]);

    // 会话没开起来（仍想武装）：冷却后重连；冷却期内（按时钟）的命中不认
    r.fireTimers();
    r.lastSocket().serverSend(READY);
    await flush();
    r.clock.now += 1_000;
    r.lastSocket().serverSend({ type: 'perception.wake', keyword: '小助手', ts: 2 });
    expect(r.wakes).toEqual(['小助手']);
    expect(r.mics.at(-1)?.closed).toBe(false);
    r.clock.now += 4_000;
    r.lastSocket().serverSend({ type: 'perception.wake', keyword: '小助手', ts: 3 });
    expect(r.wakes).toEqual(['小助手', '小助手']);
  });

  it('唤醒后会话开了（解除武装）：取消冷却重连', async () => {
    const r = rig((_keyword, current) => current.listener.disarm());
    r.listener.arm();
    r.lastSocket().serverSend(READY);
    await flush();
    r.lastSocket().serverSend({ type: 'perception.wake', keyword: '小助手', ts: 1 });
    expect(r.wakes).toEqual(['小助手']);
    expect(r.timers).toHaveLength(0);
    expect(r.sockets).toHaveLength(1);
  });

  it('开麦克风途中解除武装：开好立即关掉，不留没人管的麦克风', async () => {
    const r = rig();
    r.micMode = { kind: 'hold' };
    r.listener.arm();
    r.lastSocket().serverSend(READY);
    r.listener.disarm();
    r.pendingMic?.();
    await flush();
    expect(r.mics).toHaveLength(1);
    expect(r.mics[0]?.closed).toBe(true);
    expect(r.listener.state).toEqual({ kind: 'off' });
  });

  it('武装之前收到的唤醒帧不认（麦克风还没开）', () => {
    const r = rig();
    r.listener.arm();
    r.lastSocket().serverSend({ type: 'perception.wake', keyword: '小助手', ts: 1 });
    expect(r.wakes).toEqual([]);
  });
});

describe('bindWakeArming + 会话 store', () => {
  beforeEach(() => {
    useInteractionSessionStore.setState({ status: 'idle' });
  });

  it('会话开始（status 离开 idle）的同一拍就放掉麦克风；回到 idle 重新武装；退订后不再跟', async () => {
    const r = rig();
    const unbind = bindWakeArming(r.listener, { enabled: true, petVisible: true, liveActive: false }, useInteractionSessionStore);
    expect(r.sockets).toHaveLength(1);
    r.lastSocket().serverSend(READY);
    await flush();
    expect(r.listener.state).toEqual({ kind: 'armed' });

    useInteractionSessionStore.setState({ status: 'connecting' });
    // set 返回时已经放掉（同步订阅）
    expect(r.mics[0]?.closed).toBe(true);
    expect(r.listener.state).toEqual({ kind: 'off' });

    useInteractionSessionStore.setState({ status: 'connected' });
    expect(r.sockets).toHaveLength(1);
    useInteractionSessionStore.setState({ status: 'idle' });
    expect(r.sockets).toHaveLength(2);

    unbind();
    useInteractionSessionStore.setState({ status: 'connecting' });
    expect(r.lastSocket().closed).toBe(false);
    r.listener.disarm();
  });

  it('条件不满足（开关关 / 桌宠隐藏 / 别处有会话）→ 不武装', () => {
    for (const inputs of [
      { enabled: false, petVisible: true, liveActive: false },
      { enabled: true, petVisible: false, liveActive: false },
      { enabled: true, petVisible: true, liveActive: true },
    ]) {
      const r = rig();
      const unbind = bindWakeArming(r.listener, inputs, useInteractionSessionStore);
      expect(r.sockets).toHaveLength(0);
      expect(r.listener.state).toEqual({ kind: 'off' });
      unbind();
    }
  });
});

describe('wakeChipLabel', () => {
  const words = zhCN.pet.wake;
  it('武装中 / 引擎没在跑 / 没有麦克风权限各一句，其余照常（undefined）', () => {
    expect(wakeChipLabel({ kind: 'armed' }, words)).toBe(words.armed);
    expect(wakeChipLabel({ kind: 'waiting', reason: 'kws_not_running' }, words)).toBe(words.kwsUnavailable);
    expect(wakeChipLabel({ kind: 'waiting', reason: 'unavailable' }, words)).toBe(words.kwsUnavailable);
    expect(wakeChipLabel({ kind: 'waiting', reason: 'mic_denied' }, words)).toBe(words.micDenied);
    for (const state of [
      { kind: 'off' },
      { kind: 'connecting' },
      { kind: 'waiting', reason: 'feed_taken' },
      { kind: 'waiting', reason: 'session_active' },
      { kind: 'waiting', reason: 'disconnected' },
      { kind: 'waiting', reason: 'mic_failed' },
    ] as WakeState[]) {
      expect(wakeChipLabel(state, words)).toBeUndefined();
    }
  });
});

describe('micConstraints 裸采集', () => {
  it('raw：三项浏览器音频处理全关，指定设备仍 exact；缺省（会话上行）与以前一样', () => {
    const off = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    expect(micConstraints(undefined, true)).toEqual({ audio: off });
    expect(micConstraints('mic-1', true)).toEqual({ audio: { deviceId: { exact: 'mic-1' }, ...off } });
    expect(micConstraints()).toEqual({ audio: true });
    expect(micConstraints('mic-1')).toEqual({ audio: { deviceId: { exact: 'mic-1' } } });
  });
});
