/**
 * 下行播放排程（utils/audio.ts PcmPlayer）：同事反馈「实时口播一卡一卡、会话回放不卡」——
 * MiniCPM-o 5.5 口播块按实时节奏到达，来一块播一块没有富余，任何一块晚到都断流；回放是整段 wav。
 * - 每段口播首块先垫 PLAYBACK_PREROLL_SEC，后续块无缝接在排程尾巴上（晚到不超过垫量就不断）；
 * - 同一段里真断流了：立即续播（不补垫）并计数；空档超过 PLAYBACK_NEW_RUN_GAP_SEC 或换了口播回合算新一段，重新按开播垫量；
 *   新回合首块到时上一回合还没播完，直接接在尾巴上；
 * - context 按下行采样率建（块与 context 同采样率，接缝不各自重采样）；建不了时退回缺省；
 * - isPlaying 垫量期间不算出声；clear 之后下一块按新一段开播。
 * - 垫量可配（PcmPlayerOptions.prerollSec，来自设置 interaction.playbackPrerollEnabled / playbackPrerollMs）：传入的垫量生效；
 *   0（开关关掉）= 收到就播，但同一段里的断流照样计数；缺省 / 非法值按 PLAYBACK_PREROLL_SEC。
 * 纯 Node：AudioContext 换成可拨时钟的桩。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLAYBACK_NEW_RUN_GAP_SEC,
  PLAYBACK_PREROLL_SEC,
  PcmPlayer,
} from '../src/utils/audio';

const RATE = 24_000;

interface FakeSource {
  buffer: { duration: number } | null;
  startedAt: number | undefined;
  stopped: boolean;
  onended: (() => void) | null;
  connect(): void;
  start(at: number): void;
  stop(): void;
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static rejectSampleRate = false;
  currentTime = 0;
  readonly sampleRate: number;
  readonly destination = {};
  readonly sources: FakeSource[] = [];
  constructor(options?: { sampleRate?: number }) {
    if (options?.sampleRate !== undefined && FakeAudioContext.rejectSampleRate) throw new Error('NotSupportedError');
    this.sampleRate = options?.sampleRate ?? 48_000;
    FakeAudioContext.instances.push(this);
  }
  createAnalyser() {
    return { fftSize: 0, connect() {} };
  }
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, getChannelData: () => new Float32Array(length) };
  }
  createBufferSource(): FakeSource {
    const source: FakeSource = {
      buffer: null,
      startedAt: undefined,
      stopped: false,
      onended: null,
      connect() {},
      start(at) {
        source.startedAt = at;
      },
      stop() {
        source.stopped = true;
      },
    };
    this.sources.push(source);
    return source;
  }
  close() {
    return Promise.resolve();
  }
}

/** 一块 ms 毫秒的 24k PCM16。 */
const chunk = (ms: number) => new Int16Array((RATE * ms) / 1000);
const context = () => FakeAudioContext.instances.at(-1) as FakeAudioContext;
const starts = () => context().sources.map((source) => source.startedAt);

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeAudioContext.rejectSampleRate = false;
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PcmPlayer 排程', () => {
  it('首块先垫 PREROLL；按实时节奏到达、晚到不超过垫量的块无缝衔接，不计断流', () => {
    const player = new PcmPlayer();
    player.enqueue(chunk(1000), RATE, 1);
    const ctx = context();
    expect(ctx.sampleRate).toBe(RATE);
    expect(starts()[0]).toBeCloseTo(PLAYBACK_PREROLL_SEC);
    // 第二块 1.4s 才到（比上一块理论播完晚 0.4s，没超过垫量）：照样接在尾巴上
    ctx.currentTime = 1.4;
    player.enqueue(chunk(1000), RATE, 1);
    ctx.currentTime = 2.45;
    player.enqueue(chunk(1000), RATE, 1);
    expect(starts()[1]).toBeCloseTo(PLAYBACK_PREROLL_SEC + 1);
    expect(starts()[2]).toBeCloseTo(PLAYBACK_PREROLL_SEC + 2);
    expect(player.playbackStats()).toEqual({ runs: 1, underruns: 0, underrunMs: 0 });
  });

  it('同一回合里晚到超过垫量 = 断流：立即续播、不补垫，计数并记空了多久', () => {
    const player = new PcmPlayer();
    player.enqueue(chunk(1000), RATE, 1);
    const ctx = context();
    const tail = PLAYBACK_PREROLL_SEC + 1;
    ctx.currentTime = tail + 0.1;
    player.enqueue(chunk(1000), RATE, 1);
    expect(starts()[1]).toBeCloseTo(tail + 0.1);
    expect(player.playbackStats()).toEqual({ runs: 1, underruns: 1, underrunMs: 100 });
    // 续播之后按新尾巴接：下一块准点到不再断
    ctx.currentTime = tail + 1.05;
    player.enqueue(chunk(1000), RATE, 1);
    expect(starts()[2]).toBeCloseTo(tail + 1.1);
    expect(player.playbackStats().underruns).toBe(1);
  });

  it('新回合首块：队列空了就按开播垫量（哪怕空档没到 NEW_RUN_GAP）；上一回合还没播完就直接接在尾巴上', () => {
    const player = new PcmPlayer();
    player.enqueue(chunk(1000), RATE, 1);
    const ctx = context();
    const tail = PLAYBACK_PREROLL_SEC + 1;
    ctx.currentTime = tail + 0.1;
    player.enqueue(chunk(1000), RATE, 2);
    expect(starts()[1]).toBeCloseTo(tail + 0.1 + PLAYBACK_PREROLL_SEC);
    expect(player.playbackStats()).toEqual({ runs: 2, underruns: 0, underrunMs: 0 });
    // 回合 3 的首块在回合 2 播完之前就到：接在尾巴上，不再垫
    ctx.currentTime = tail + 0.2;
    player.enqueue(chunk(500), RATE, 3);
    expect(starts()[2]).toBeCloseTo(tail + 0.1 + PLAYBACK_PREROLL_SEC + 1);
    expect(player.playbackStats().runs).toBe(2);
  });

  it('空档超过 NEW_RUN_GAP 算新一段口播：重新按开播垫量，不计断流', () => {
    const player = new PcmPlayer();
    player.enqueue(chunk(500), RATE);
    const ctx = context();
    const tail = PLAYBACK_PREROLL_SEC + 0.5;
    ctx.currentTime = tail + PLAYBACK_NEW_RUN_GAP_SEC + 0.1;
    player.enqueue(chunk(500), RATE);
    expect(starts()[1]).toBeCloseTo(ctx.currentTime + PLAYBACK_PREROLL_SEC);
    expect(player.playbackStats()).toEqual({ runs: 2, underruns: 0, underrunMs: 0 });
  });

  it('isPlaying：垫量期间不算出声，开播后到尾巴之前算；clear 后下一块按新一段开播', () => {
    const player = new PcmPlayer();
    player.enqueue(chunk(1000), RATE);
    const ctx = context();
    expect(player.isPlaying()).toBe(false);
    ctx.currentTime = PLAYBACK_PREROLL_SEC + 0.01;
    expect(player.isPlaying()).toBe(true);
    expect(player.clear()).toBe(true);
    expect(ctx.sources[0]?.stopped).toBe(true);
    expect(player.isPlaying()).toBe(false);
    ctx.currentTime = 0.6;
    player.enqueue(chunk(1000), RATE);
    expect(starts()[1]).toBeCloseTo(0.6 + PLAYBACK_PREROLL_SEC);
    expect(player.playbackStats()).toEqual({ runs: 2, underruns: 0, underrunMs: 0 });
  });

  it('不支持指定采样率时退回缺省 context，照常排播', () => {
    FakeAudioContext.rejectSampleRate = true;
    const player = new PcmPlayer();
    player.enqueue(chunk(200), RATE);
    expect(context().sampleRate).toBe(48_000);
    expect(starts()[0]).toBeCloseTo(PLAYBACK_PREROLL_SEC);
  });
});

describe('PcmPlayer 可配垫量（PcmPlayerOptions.prerollSec）', () => {
  it('传入的垫量生效：首块 / 新回合首块都按它垫；晚到不超过它就不断（缺省 0.5s 在这里会断）', () => {
    const preroll = 0.8;
    const player = new PcmPlayer(undefined, undefined, { prerollSec: preroll });
    player.enqueue(chunk(1000), RATE, 1);
    const ctx = context();
    expect(starts()[0]).toBeCloseTo(preroll);
    // 第二块晚到 0.7s（> 缺省 0.5s，< 0.8s）：照样接在尾巴上
    ctx.currentTime = 1.7;
    player.enqueue(chunk(1000), RATE, 1);
    expect(starts()[1]).toBeCloseTo(preroll + 1);
    expect(player.playbackStats()).toEqual({ runs: 1, underruns: 0, underrunMs: 0 });
    // 新回合首块（队列已空）按同一个垫量开播
    ctx.currentTime = preroll + 2 + 0.1;
    player.enqueue(chunk(500), RATE, 2);
    expect(starts()[2]).toBeCloseTo(ctx.currentTime + preroll);
    expect(player.playbackStats().runs).toBe(2);
  });

  it('垫量 0（设置里关掉）：收到就播、立即出声；同一段里的断流照样计数并立即续播', () => {
    const player = new PcmPlayer(undefined, undefined, { prerollSec: 0 });
    const ctxAt = (time: number) => {
      context().currentTime = time;
    };
    player.enqueue(chunk(1000), RATE, 1);
    expect(starts()[0]).toBe(0);
    expect(player.isPlaying()).toBe(true);
    // 第二块晚到 0.1s：断流计数，立即续播
    ctxAt(1.1);
    player.enqueue(chunk(1000), RATE, 1);
    expect(starts()[1]).toBeCloseTo(1.1);
    expect(player.playbackStats()).toEqual({ runs: 1, underruns: 1, underrunMs: 100 });
    // 新回合首块也不垫
    ctxAt(2.3);
    player.enqueue(chunk(500), RATE, 2);
    expect(starts()[2]).toBeCloseTo(2.3);
    expect(player.playbackStats()).toEqual({ runs: 2, underruns: 1, underrunMs: 100 });
  });

  it('缺省 / 非法值（undefined、负数、NaN、Infinity）按 PLAYBACK_PREROLL_SEC', () => {
    for (const prerollSec of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      FakeAudioContext.instances = [];
      const player = new PcmPlayer(undefined, undefined, { prerollSec });
      player.enqueue(chunk(200), RATE);
      expect(starts()[0], String(prerollSec)).toBeCloseTo(PLAYBACK_PREROLL_SEC);
    }
  });
});

describe('PcmPlayer 回声消除参考抽头（PcmPlayerOptions.onReference / onReferenceClear）', () => {
  it('每段入队回调参考（原样 pcm / 源率 / 出声墙钟时刻，墙钟随排程推进）', () => {
    const refs: Array<{ pcm: Int16Array; rate: number; ms: number }> = [];
    const player = new PcmPlayer(undefined, undefined, { onReference: (pcm, rate, ms) => void refs.push({ pcm, rate, ms }) });
    const first = chunk(1000);
    player.enqueue(first, RATE, 1);
    const ctx = context();
    expect(refs).toHaveLength(1);
    expect(refs[0]?.pcm).toBe(first); // 原样传参，不复制
    expect(refs[0]?.rate).toBe(RATE);
    expect(Number.isFinite(refs[0]?.ms)).toBe(true);
    // 第二段接在排程尾巴上：出声墙钟比第一段晚约 1s（1000ms 一段）
    ctx.currentTime = 1.0;
    player.enqueue(chunk(1000), RATE, 1);
    expect(refs).toHaveLength(2);
    expect((refs[1]?.ms ?? 0) - (refs[0]?.ms ?? 0)).toBeCloseTo(1000, 0);
  });

  it('打断（clear 有待播）通知 AEC 截断；空队列 clear 不通知', () => {
    let clearedAt: number | undefined;
    const player = new PcmPlayer(undefined, undefined, { onReferenceClear: (ms) => void (clearedAt = ms) });
    player.enqueue(chunk(1000), RATE, 1);
    expect(player.clear()).toBe(true);
    expect(Number.isFinite(clearedAt)).toBe(true);
    clearedAt = undefined;
    expect(player.clear()).toBe(false); // 队列已空
    expect(clearedAt).toBeUndefined();
  });
});
