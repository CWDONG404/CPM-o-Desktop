/**
 * 抓帧锁相（utils/frameClock）：用一个照 core UnitFramer 写的分帧器模拟切点，验证
 * - 有锚点（unit.tick 带 audioSeq + pendingSamples）后，每个 unit 恰好抓一帧、且抓在凑满该 unit 的那一块之前；
 * - tick 晚到（后面又发了几块）、块大小不规则（换麦克风补零块）都不乱；
 * - 没有锚点（会话刚开始 / 老服务端）时退回按样本计数每 unit 一帧，第一块就抓；
 * - 到期没发出去（未连接 / 画面没就绪）就一直到期；来源变了下一块就抓；陌生 seq 的 tick 不锚。
 */
import { describe, expect, it } from 'vitest';
import { FRAME_CLOCK_UNIT_SAMPLES, UnitFrameClock } from '../src/utils/frameClock';

const UNIT = FRAME_CLOCK_UNIT_SAMPLES;
const CHUNK = 2_048;

/** core 分帧器：攒满 UNIT 个样本切一个 unit；返回这一块切出的 unit 数与切完的余量。 */
class FramerSim {
  private buffered = 0;
  push(samples: number): { cuts: number; pending: number } {
    this.buffered += samples;
    let cuts = 0;
    while (this.buffered >= UNIT) {
      this.buffered -= UNIT;
      cuts += 1;
    }
    return { cuts, pending: this.buffered };
  }
}

interface Trace {
  /** 每次切点：凑满它的块 seq、那一块之前（同一块前）有没有发帧。 */
  cuts: Array<{ seq: number; framedBefore: boolean }>;
  frames: number[];
}

/**
 * 跑 chunks 块：每块先问时钟、到期就「发帧」（markCaptured），再「发块」给分帧器；切出 unit 就按 tickDelay 块之后把 tick 喂回时钟。
 * framerStartSeq：分帧器从哪一块开始收（模拟会话建立前的块被丢弃）。
 */
function run(sizes: number[], options: { tickDelay?: number; framerStartSeq?: number; anchored?: boolean } = {}): Trace {
  const clock = new UnitFrameClock();
  const framer = new FramerSim();
  const trace: Trace = { cuts: [], frames: [] };
  const pendingTicks: Array<{ at: number; seq: number; pending: number }> = [];
  let lastFrameBefore = -1;
  sizes.forEach((samples, seq) => {
    // 到点的 tick 先送达（模拟下行在两块之间到）
    for (const tick of pendingTicks.filter((item) => item.at <= seq)) {
      if (options.anchored !== false) clock.onTick(tick.seq, tick.pending);
      pendingTicks.splice(pendingTicks.indexOf(tick), 1);
    }
    if (clock.beforeChunk(seq, samples)) {
      clock.markCaptured();
      trace.frames.push(seq);
      lastFrameBefore = seq;
    }
    if (seq < (options.framerStartSeq ?? 0)) return;
    const { cuts, pending } = framer.push(samples);
    for (let index = 0; index < cuts; index += 1) {
      trace.cuts.push({ seq, framedBefore: lastFrameBefore === seq });
      pendingTicks.push({ at: seq + 1 + (options.tickDelay ?? 0), seq, pending });
    }
  });
  return trace;
}

describe('UnitFrameClock', () => {
  it('有锚点后：每个 unit 恰好一帧，抓在凑满该 unit 的那一块之前', () => {
    const trace = run(Array.from({ length: 800 }, () => CHUNK)); // 约 102 秒
    const anchored = trace.cuts.slice(1); // 第一个切点之前还没有锚点
    expect(anchored.length).toBeGreaterThan(95);
    expect(anchored.every((cut) => cut.framedBefore)).toBe(true);
    // 帧数 = 切点数 + 开头第一帧（第一块就抓）+ 锚定前按计数抓的那一帧
    const firstCut = trace.cuts[0]!.seq;
    const extra = trace.frames.filter((seq) => seq <= firstCut).length;
    expect(trace.frames.length).toBe(anchored.length + extra);
    expect(extra).toBeLessThanOrEqual(2);
  });

  it('tick 晚到 3 块（RTT 远大于一个块）照样锁在切点前', () => {
    const trace = run(Array.from({ length: 400 }, () => CHUNK), { tickDelay: 3 });
    const anchored = trace.cuts.slice(2);
    expect(anchored.every((cut) => cut.framedBefore)).toBe(true);
    expect(trace.frames.length - trace.cuts.length).toBeLessThanOrEqual(2);
  });

  it('块大小不规则（换麦克风时的补零块）也逐个切点对齐', () => {
    const sizes = Array.from({ length: 600 }, (_, index) => (index % 37 === 5 ? 1_024 : index % 53 === 9 ? 4_096 : CHUNK));
    const trace = run(sizes);
    expect(trace.cuts.slice(1).every((cut) => cut.framedBefore)).toBe(true);
  });

  it('会话建立前的块不进分帧器：锚定后照样对齐', () => {
    const trace = run(Array.from({ length: 300 }, () => CHUNK), { framerStartSeq: 11 });
    expect(trace.cuts.slice(1).every((cut) => cut.framedBefore)).toBe(true);
  });

  it('没有锚点（老服务端）：第一块就抓，之后按样本计数每 unit 一帧', () => {
    const trace = run(Array.from({ length: 160 }, () => CHUNK), { anchored: false });
    expect(trace.frames[0]).toBe(0);
    const gaps = trace.frames.slice(1).map((seq, index) => (seq - trace.frames[index]!) * CHUNK);
    expect(gaps.every((gap) => gap > UNIT - CHUNK && gap <= UNIT + CHUNK)).toBe(true);
    // 160 块 ≈ 20.5 秒：每秒一帧左右
    expect(trace.frames.length).toBeGreaterThanOrEqual(19);
    expect(trace.frames.length).toBeLessThanOrEqual(22);
  });

  it('到期没发出去就一直到期；发出去后才清', () => {
    const clock = new UnitFrameClock();
    expect(clock.beforeChunk(0, CHUNK)).toBe(true); // 第一块就到期
    expect(clock.beforeChunk(1, CHUNK)).toBe(true); // 没 markCaptured：还到期
    clock.markCaptured();
    expect(clock.beforeChunk(2, CHUNK)).toBe(false);
  });

  it('来源变了（requestFrame）：下一块就抓', () => {
    const clock = new UnitFrameClock();
    clock.beforeChunk(0, CHUNK);
    clock.markCaptured();
    expect(clock.beforeChunk(1, CHUNK)).toBe(false);
    clock.requestFrame();
    expect(clock.beforeChunk(2, CHUNK)).toBe(true);
  });

  it('陌生 seq / 越界余量的 tick 不锚', () => {
    const clock = new UnitFrameClock();
    clock.beforeChunk(0, CHUNK);
    clock.markCaptured();
    clock.onTick(999, 100); // 没发过的块
    clock.onTick(0, UNIT); // 余量不可能 ≥ 一个 unit
    clock.onTick(0, -1);
    // 仍按虚拟 unit 时钟走：第 0–6 块攒了 14336 个样本，第 7 块会越过 16000 → 在第 7 块之前到期
    const due = Array.from({ length: 8 }, (_, index) => {
      const value = clock.beforeChunk(index + 1, CHUNK);
      if (value) clock.markCaptured();
      return value;
    });
    expect(due).toEqual([false, false, false, false, false, false, true, false]);
  });

  it('reset：清掉锚点与历史，第一块就抓', () => {
    const clock = new UnitFrameClock();
    for (let seq = 0; seq < 20; seq += 1) if (clock.beforeChunk(seq, CHUNK)) clock.markCaptured();
    clock.onTick(15, 1_000);
    clock.reset();
    expect(clock.beforeChunk(0, CHUNK)).toBe(true);
  });
});
