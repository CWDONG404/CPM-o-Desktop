/**
 * 上行麦克风管线（utils/micUplink.ts）：会话中换设备 / 设备拔掉时上行不断流（音频时钟红线：静音≠停止发送）。
 * 假时钟 + 假采集：每路采集由测试按 128ms 节拍推块；验证
 * - 换设备先接后断：新设备开好之前旧的照常发；开好后旧的关掉，间隙按节拍补等长全零块，直到新设备第一块；
 * - 新设备打不开：旧管线原样不动、不补零；
 * - 轨道结束（拔掉）：立刻补零 + 通知；旧代的残留块丢弃；
 * - 看门狗：1 秒没块就补零，真块回来即停；定时器迟到（主线程卡过）先等一拍；
 * - 定时补零被节流时，真块到达前先把欠的补齐；连点两个设备串行切；关闭时丢弃还在打开的新设备。
 */
import { describe, expect, it } from 'vitest';
import { MIC_CHUNK_SAMPLES } from '../src/utils/audio';
import { MicUplink, UPLINK_CHUNK_MS, UPLINK_STALL_MS, type UplinkCapture, type UplinkCaptureHandlers, type UplinkTimers } from '../src/utils/micUplink';

/** 手动推进的假时钟（setInterval 到点按顺序触发）。 */
class FakeClock implements UplinkTimers {
  time = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { fn: () => void; ms: number; due: number }>();
  now(): number {
    return this.time;
  }
  setInterval(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { fn, ms, due: this.time + ms });
    return id;
  }
  clearInterval(id: unknown): void {
    this.timers.delete(id as number);
  }
  /** 推进到 target，期间到点的定时器依次触发（同一时刻按到期先后）。 */
  advanceTo(target: number): void {
    for (;;) {
      let nextId: number | undefined;
      let nextDue = Infinity;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && timer.due < nextDue) {
          nextDue = timer.due;
          nextId = id;
        }
      }
      if (nextId === undefined) break;
      const timer = this.timers.get(nextId)!;
      this.time = timer.due;
      timer.due += timer.ms;
      timer.fn();
    }
    this.time = target;
  }
  /** 跳过定时器直接改时间（模拟主线程卡住 / 后台节流）。 */
  jumpTo(target: number): void {
    this.time = target;
    for (const timer of this.timers.values()) if (timer.due < target) timer.due = target;
  }
}

interface FakeCapture extends UplinkCapture {
  handlers: UplinkCaptureHandlers;
  closed: boolean;
  requested: string | undefined;
  /** 推一块（每块首样本写上标记，便于认出是谁发的）。 */
  push(mark: number): void;
}

function harness(options: { failOpen?: (deviceId: string | undefined) => unknown } = {}) {
  const clock = new FakeClock();
  const emitted: Array<{ at: number; mark: number; length: number }> = [];
  const opened: FakeCapture[] = [];
  const pendingOpens: Array<() => void> = [];
  const lost: string[] = [];
  let manualOpen = false;
  const uplink = new MicUplink({
    timers: clock,
    emit: (pcm16) => emitted.push({ at: clock.time, mark: pcm16[0] ?? 0, length: pcm16.length }),
    onDeviceLost: (info) => lost.push(info.label),
    open: (deviceId, handlers) =>
      new Promise((resolve, reject) => {
        const finish = (): void => {
          const failure = options.failOpen?.(deviceId);
          if (failure !== undefined) {
            reject(failure);
            return;
          }
          const capture: FakeCapture = {
            handlers,
            closed: false,
            requested: deviceId,
            label: `mic:${deviceId ?? 'default'}`,
            deviceId: deviceId ?? 'default-device',
            readLevel: () => 0.5,
            close() {
              capture.closed = true;
            },
            push(mark) {
              const pcm = new Int16Array(MIC_CHUNK_SAMPLES);
              pcm[0] = mark;
              handlers.onChunk(pcm);
            },
          };
          opened.push(capture);
          resolve(capture);
        };
        if (manualOpen) pendingOpens.push(finish);
        else finish();
      }),
  });
  return {
    clock,
    emitted,
    opened,
    lost,
    uplink,
    /** 之后的 open 要等 releaseOpen() 才完成（模拟 getUserMedia 要花时间）。 */
    holdOpens(): void {
      manualOpen = true;
    },
    releaseOpen(): void {
      pendingOpens.shift()?.();
    },
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const zeros = (list: Array<{ mark: number }>): number => list.filter((item) => item.mark === 0).length;

/** 相邻两块的覆盖时间差都不超过一块（上行没断）。 */
function assertContinuous(emitted: Array<{ at: number }>, from: number, to: number): void {
  const window = emitted.filter((item) => item.at >= from && item.at <= to);
  for (let i = 1; i < window.length; i += 1) expect(window[i]!.at - window[i - 1]!.at).toBeLessThanOrEqual(UPLINK_CHUNK_MS + UPLINK_CHUNK_MS / 2);
}

describe('MicUplink', () => {
  it('start：真块原样发出，读电平走当前采集', async () => {
    const h = harness();
    await h.uplink.start('mic-a');
    h.opened[0]!.push(11);
    expect(h.emitted).toEqual([{ at: 0, mark: 11, length: MIC_CHUNK_SAMPLES }]);
    expect(h.uplink.readLevel()).toBe(0.5);
    expect(h.uplink.label).toBe('mic:mic-a');
    expect(h.uplink.requestedDeviceId).toBe('mic-a');
  });

  it('换设备：先接后断——打开期间旧的照常发，开好后旧的关掉、按节拍补零到新设备第一块，上行不断', async () => {
    const h = harness();
    await h.uplink.start('mic-a');
    const old = h.opened[0]!;
    for (let t = 0; t <= 512; t += UPLINK_CHUNK_MS) {
      h.clock.advanceTo(t);
      old.push(1);
    }
    h.holdOpens();
    const switching = h.uplink.switchTo('mic-b');
    // 新设备打开要 300ms：这期间旧设备继续发
    h.clock.advanceTo(640);
    old.push(1);
    h.clock.advanceTo(700);
    await flush();
    h.releaseOpen();
    const result = await switching;
    expect(result).toMatchObject({ ok: true, label: 'mic:mic-b' });
    expect(old.closed).toBe(true);
    expect(h.uplink.isFilling).toBe(true);
    // 旧管线关掉后残留的块（端口里排着的消息）一律丢
    old.push(1);
    // 新管线第一块在打开后 128ms+ 才到：期间补零
    h.clock.advanceTo(900);
    const fresh = h.opened[1]!;
    fresh.push(2);
    expect(h.uplink.isFilling).toBe(false);
    for (let t = 1028; t <= 1540; t += UPLINK_CHUNK_MS) {
      h.clock.advanceTo(t);
      fresh.push(2);
    }
    const marks = h.emitted.map((item) => item.mark);
    expect(marks.filter((mark) => mark === 1)).toHaveLength(6); // 旧设备 0..640 共 6 块，关后的残留没发
    // 旧设备最后一块止于 640；新设备第一块 900 到达、覆盖 772..900：中间只欠 640..768 一块零块（余下 4ms 不足半块不补）
    expect(zeros(h.emitted)).toBe(1);
    expect(h.emitted.every((item) => item.length === MIC_CHUNK_SAMPLES)).toBe(true);
    assertContinuous(h.emitted, 0, 1540);
    // 总块数跟墙钟对得上（1540ms ≈ 12 块 + 起点那块，允许一块误差）
    expect(Math.abs(h.emitted.length - (1540 / UPLINK_CHUNK_MS + 1))).toBeLessThanOrEqual(1);
  });

  it('新设备打不开：旧管线原样不动、不补零，返回失败原因', async () => {
    const boom = Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
    const h = harness({ failOpen: (deviceId) => (deviceId === 'gone' ? boom : undefined) });
    await h.uplink.start('mic-a');
    const result = await h.uplink.switchTo('gone');
    expect(result).toEqual({ ok: false, error: boom });
    expect(h.opened[0]!.closed).toBe(false);
    expect(h.uplink.isFilling).toBe(false);
    h.opened[0]!.push(5);
    expect(h.emitted.at(-1)?.mark).toBe(5);
    expect(h.uplink.requestedDeviceId).toBe('mic-a');
  });

  it('轨道结束（拔掉）：立刻关掉、补零维持时钟并通知；之后切到系统默认，第一块到达即停补零', async () => {
    const h = harness();
    await h.uplink.start('usb-mic');
    const old = h.opened[0]!;
    old.push(1);
    h.clock.advanceTo(100);
    old.handlers.onEnded();
    expect(old.closed).toBe(true);
    expect(h.lost).toEqual(['mic:usb-mic']);
    expect(h.uplink.capturing).toBe(false);
    expect(h.uplink.readLevel()).toBe(0);
    old.push(1); // 已关的旧代残留：丢
    h.clock.advanceTo(1_000);
    expect(zeros(h.emitted)).toBe(7); // 0 之后到 1000ms：128…896 共 7 块
    await h.uplink.switchTo(undefined);
    h.clock.advanceTo(1_200);
    h.opened[1]!.push(3);
    expect(h.uplink.isFilling).toBe(false);
    assertContinuous(h.emitted, 0, 1_200);
    expect(h.emitted.filter((item) => item.mark === 1)).toHaveLength(1);
  });

  it('看门狗：超过 1 秒没块就补零（把欠的一次补齐），真块回来即停', async () => {
    const h = harness();
    await h.uplink.start(undefined);
    h.opened[0]!.push(1);
    h.clock.advanceTo(UPLINK_STALL_MS - 10);
    expect(zeros(h.emitted)).toBe(0);
    h.clock.advanceTo(UPLINK_STALL_MS + 260);
    expect(h.uplink.isFilling).toBe(true);
    expect(zeros(h.emitted)).toBeGreaterThanOrEqual(8);
    h.opened[0]!.push(1);
    expect(h.uplink.isFilling).toBe(false);
    // 发现时一次补齐：覆盖的时长跟墙钟对得上（发出时刻有 1 秒空档是看门狗的判定期，模型那边只是晚收到，不少收）
    expect(Math.abs(h.emitted.length * UPLINK_CHUNK_MS - (UPLINK_STALL_MS + 260 + UPLINK_CHUNK_MS))).toBeLessThanOrEqual(UPLINK_CHUNK_MS);
  });

  it('看门狗定时器自己迟到（主线程刚卡过）：先等一拍，排队的真块先到就不插静音', async () => {
    const h = harness();
    await h.uplink.start(undefined);
    h.clock.advanceTo(250);
    h.opened[0]!.push(1);
    // 主线程卡 1.4 秒：定时器和真块都被挡住
    h.clock.jumpTo(1_650);
    h.clock.advanceTo(1_650); // 迟到的看门狗先跑：判定为卡顿，等一拍
    expect(zeros(h.emitted)).toBe(0);
    for (let i = 0; i < 11; i += 1) h.opened[0]!.push(1); // 排队的真块随后到达
    h.clock.advanceTo(2_000);
    expect(zeros(h.emitted)).toBe(0);
  });

  it('补零定时器被节流：真块到达前先把欠的零块补齐（四舍五入到整块）', async () => {
    const h = harness();
    await h.uplink.start('a');
    h.opened[0]!.push(1);
    h.holdOpens();
    const switching = h.uplink.switchTo('b');
    await flush();
    h.releaseOpen();
    await switching;
    // 定时器一次都没跑（后台节流）：1 秒后新设备第一块到达
    h.clock.jumpTo(1_000);
    h.opened[1]!.push(2);
    // 0 之后欠到 872ms（新块覆盖 872..1000）：补 round(872/128)=7 块
    expect(zeros(h.emitted)).toBe(7);
    expect(h.emitted.at(-1)?.mark).toBe(2);
  });

  it('连点两个设备按顺序切；关闭时丢弃还在打开的新设备', async () => {
    const h = harness();
    await h.uplink.start('a');
    const first = h.uplink.switchTo('b');
    const second = h.uplink.switchTo('c');
    await Promise.all([first, second]);
    expect(h.opened.map((capture) => capture.requested)).toEqual(['a', 'b', 'c']);
    expect(h.opened.map((capture) => capture.closed)).toEqual([true, true, false]);
    expect(h.uplink.requestedDeviceId).toBe('c');

    h.holdOpens();
    const pending = h.uplink.switchTo('d');
    await flush();
    h.uplink.close();
    h.releaseOpen();
    expect(await pending).toMatchObject({ ok: false });
    expect(h.opened.every((capture) => capture.closed)).toBe(true);
    const count = h.emitted.length;
    h.clock.advanceTo(5_000);
    expect(h.emitted.length).toBe(count); // 关了就不再补零
  });
});
