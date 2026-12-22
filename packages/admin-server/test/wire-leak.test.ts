/**
 * wire 泄漏回归（用户观察项）：交互 WS socket close 后——
 * - 双工回路的 1s tick 定时器必须被清（不再下发帧、不再喂 wire 台账）——回路用测试替身
 *   （tickingDuplex：只在本文件里，按秒下发 unit.tick，模拟真实回路的音频时钟）；
 * - 该连接的 wire sessionId 不再有新事件进台账入口（收尾冲刷窗口之外零增量）；
 * - 全局无残留活跃定时器（假时钟计数归零）。
 *
 * 用假时钟推进覆盖 "close 后 ~600ms（2s 桶巡检收尾窗口）" 与更长静默期。
 * 台账侧的"收尾冲刷只发生一次、之后无新 ordinal"由 core 的
 * wire-ledger.test.ts（泄漏回归用例）在 WireLedgerService 上断言。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InteractionDuplex, InteractionServerMessage, WireLedgerGateway, WireRecordInput } from '@cpmo/protocol';
import { createSessionBridge } from '../src/session-bridge';

/** 测试替身：session.start 后每秒一拍 unit.tick 的双工回路（stop 必须清掉定时器）。 */
function tickingDuplex(): InteractionDuplex {
  let listener: ((message: InteractionServerMessage) => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let unitIndex = 0;
  return {
    handleClientMessage(message) {
      if (message.type !== 'session.start' || timer !== undefined) return;
      timer = setInterval(() => {
        listener?.({ type: 'unit.tick', unitIndex, lane: 'listen', ts: Date.now() });
        unitIndex += 1;
      }, 1_000);
    },
    onMessage(fn) {
      listener = fn;
    },
    start() {},
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      listener = undefined;
    },
  };
}

type Handler = (...args: unknown[]) => void;

/** 假浏览器 socket（session-bridge 只用 on/send/readyState/OPEN/terminate）。 */
class FakeSocket {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: string[] = [];
  private readonly handlers = new Map<string, Handler[]>();

  on(event: string, handler: Handler): this {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return this;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  terminate(): void {
    this.readyState = 3;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }
}

/** 记录型 wire 网关：record 调用逐条留痕（台账入口的忠实观测面）。 */
function recordingWireGateway(): { gateway: WireLedgerGateway; records: WireRecordInput[] } {
  const records: WireRecordInput[] = [];
  const gateway: WireLedgerGateway = {
    record: (input) => {
      records.push(input);
      return undefined;
    },
    listSessions: () => [],
    listEvents: () => [],
    stats: (sessionId) => ({
      sessionId,
      eventCount: 0,
      upCount: 0,
      downCount: 0,
      totalBytes: 0,
      byEventType: {},
      byGeneration: [],
      firstAt: 0,
      lastAt: 0,
    }),
  };
  return { gateway, records };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('session-bridge wire 泄漏回归', () => {
  it('socket close 后：duplex 定时器已清、无新下发帧、该 sessionId 无新台账写入', () => {
    vi.useFakeTimers();
    const { gateway, records } = recordingWireGateway();
    const bridge = createSessionBridge({ wire: gateway, createDuplex: tickingDuplex });
    const socket = new FakeSocket();
    bridge.wss.emit('connection', socket);
    expect(bridge.activeCount()).toBe(1);

    // session.start 后推进 3 秒：回路按秒下发 unit.tick，全部进台账入口
    socket.emit('message', JSON.stringify({ type: 'session.start', options: { muteOnConnect: false } }));
    vi.advanceTimersByTime(3_000);
    expect(socket.sent.length).toBeGreaterThanOrEqual(3);
    const downBefore = records.filter((r) => r.direction === 'down').length;
    expect(downBefore).toBeGreaterThanOrEqual(3);
    const sessionId = records[records.length - 1]!.sessionId;
    expect(sessionId.startsWith('interaction')).toBe(true);

    // 浏览器断开：session-bridge 必须 stop 双工回路（清 tick 定时器）
    socket.emit('close');
    expect(bridge.activeCount()).toBe(0);
    const sentAtClose = socket.sent.length;
    const recordsAtClose = records.length;

    // 覆盖 2s 桶巡检收尾冲刷窗口（600ms）+ 更长静默期：零增量才算没泄漏
    vi.advanceTimersByTime(600);
    expect(socket.sent.length).toBe(sentAtClose);
    expect(records.length).toBe(recordsAtClose);
    vi.advanceTimersByTime(10_000);
    expect(socket.sent.length).toBe(sentAtClose);
    expect(records.filter((r) => r.sessionId === sessionId).length).toBe(
      records.slice(0, recordsAtClose).filter((r) => r.sessionId === sessionId).length,
    );
    // duplex 的 setInterval 已被 clearInterval：无残留活跃定时器
    expect(vi.getTimerCount()).toBe(0);

    bridge.close();
  });

  it('socket error 同样清场：定时器与台账入口零增量', () => {
    vi.useFakeTimers();
    const { gateway, records } = recordingWireGateway();
    const bridge = createSessionBridge({ wire: gateway, createDuplex: tickingDuplex });
    const socket = new FakeSocket();
    bridge.wss.emit('connection', socket);
    socket.emit('message', JSON.stringify({ type: 'session.start', options: { muteOnConnect: false } }));
    vi.advanceTimersByTime(2_000);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    socket.emit('error', new Error('boom'));
    const recordsAtError = records.length;
    vi.advanceTimersByTime(5_000);
    expect(records.length).toBe(recordsAtError);
    expect(vi.getTimerCount()).toBe(0);

    bridge.close();
  });

  it('未接入交互桥（未随 core 启动）：session.start 如实报 unavailable，不产生任何模拟帧、不起定时器', () => {
    vi.useFakeTimers();
    const { gateway, records } = recordingWireGateway();
    const bridge = createSessionBridge({ wire: gateway });
    const socket = new FakeSocket();
    bridge.wss.emit('connection', socket);
    socket.emit('message', JSON.stringify({ type: 'session.start', options: { muteOnConnect: true } }));
    vi.advanceTimersByTime(5_000);
    const frames = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    expect(frames).toEqual([
      expect.objectContaining({ type: 'session.state', active: false, muted: true, errorKind: 'unavailable' }),
    ]);
    expect(String(frames[0]?.error)).toContain('语音会话服务未接入');
    expect(vi.getTimerCount()).toBe(0);
    expect(records.filter((record) => record.direction === 'down')).toHaveLength(1);
    socket.emit('close');
    bridge.close();
  });
});
