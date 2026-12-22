/**
 * 连播（utils/playlist.ts）：合并气泡由多段录音组成，回放钮 / 播放条按顺序一段接一段放。
 * - 进度 / 跳转按总时长算（元数据时长；0 时长的段不至于除零）；
 * - SequentialPlayer 喂音频替身：ended 接下一段、error 跳过坏段、play() 被拒就停、过期的拒绝不动状态、
 *   再点同一条停、点别的条目换成它从头放、单段沿用 duration 算进度。
 */
import { describe, expect, it } from 'vitest';
import { SequentialPlayer, playlistOffsetMs, playlistProgress, playlistSeek, playlistTotalMs, type AudioLike, type PlaybackState } from '../src/utils/playlist';

const parts = [
  { id: 'p1', durationMs: 880 },
  { id: 'p2', durationMs: 1_000 },
  { id: 'p3', durationMs: 680 },
];

describe('连播进度与跳转', () => {
  it('总时长 / 段前偏移 / 整体进度', () => {
    expect(playlistTotalMs(parts)).toBe(2_560);
    expect(playlistOffsetMs(parts, 2)).toBe(1_880);
    expect(playlistProgress(parts, 0, 0)).toBe(0);
    expect(playlistProgress(parts, 1, 0.5)).toBeCloseTo((880 + 500) / 2_560);
    expect(playlistProgress(parts, 2, 99)).toBe(1); // 段内超出元数据时长按段长封顶
    expect(playlistProgress([], 0, 1)).toBe(0);
    expect(playlistProgress([{ durationMs: 0 }, { durationMs: 0 }], 0, 3)).toBe(0.5); // 总时长 0：按段数均分
  });

  it('点进度条：比例 → 第几段、段内第几秒（最后一段吃掉末尾）', () => {
    expect(playlistSeek(parts, 0)).toEqual({ index: 0, offsetSec: 0 });
    expect(playlistSeek(parts, 1_000 / 2_560)).toEqual({ index: 1, offsetSec: 0.12 });
    expect(playlistSeek(parts, 1)).toEqual({ index: 2, offsetSec: 0.68 });
    expect(playlistSeek(parts, Number.NaN)).toEqual({ index: 0, offsetSec: 0 });
    expect(playlistSeek([{ durationMs: 0 }, { durationMs: 0 }], 0.75)).toEqual({ index: 1, offsetSec: 0 });
  });
});

/** HTMLAudioElement 替身：记录 src 变化与 play/pause；play() 的结果可逐次指定。 */
class FakeAudio implements AudioLike {
  src = '';
  preload = '';
  currentTime = 0;
  duration = Number.NaN;
  onended: ((event: Event) => unknown) | null = null;
  onerror: ((event: Event | string) => unknown) | null = null;
  ontimeupdate: ((event: Event) => unknown) | null = null;
  readonly played: string[] = [];
  paused = 0;
  /** 下一次 play() 的结果（缺省成功）。 */
  nextPlay: Array<() => Promise<void>> = [];
  play(): Promise<void> {
    this.played.push(this.src);
    return (this.nextPlay.shift() ?? (() => Promise.resolve()))();
  }
  pause(): void {
    this.paused += 1;
  }
  end(): void {
    this.onended?.(new Event('ended'));
  }
  fail(): void {
    this.onerror?.(new Event('error'));
  }
  time(seconds: number): void {
    this.currentTime = seconds;
    this.ontimeupdate?.(new Event('timeupdate'));
  }
}

function harness() {
  const audio = new FakeAudio();
  const states: PlaybackState[] = [];
  const player = new SequentialPlayer({ createAudio: () => audio, urlOf: (id) => `/rec/${id}.wav`, onChange: (state) => states.push(state) });
  return { audio, states, player, last: () => states[states.length - 1] };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('SequentialPlayer：合并气泡顺序连播', () => {
  it('一段放完接下一段，进度按总时长走，最后一段放完收尾', () => {
    const { audio, player, last } = harness();
    player.toggle('p1', parts);
    expect(audio.preload).toBe('none');
    expect(audio.played).toEqual(['/rec/p1.wav']);
    expect(last()).toEqual({ playingId: 'p1', progress: 0 });
    audio.time(0.44);
    expect(last()?.progress).toBeCloseTo(440 / 2_560);
    audio.end();
    expect(audio.played).toEqual(['/rec/p1.wav', '/rec/p2.wav']);
    audio.time(0.5);
    expect(last()?.progress).toBeCloseTo((880 + 500) / 2_560);
    audio.end();
    audio.end();
    expect(audio.played).toEqual(['/rec/p1.wav', '/rec/p2.wav', '/rec/p3.wav']);
    expect(last()).toEqual({ playingId: null, progress: 0 });
    expect(player.playingId).toBeNull();
  });

  it('某一段加载失败：跳过接着放；它那次 play() 晚到的拒绝不打断后面的段', async () => {
    const { audio, player, last } = harness();
    let rejectSecond: (error: Error) => void = () => {};
    audio.nextPlay = [() => Promise.resolve(), () => new Promise<void>((_, reject) => (rejectSecond = reject))];
    player.toggle('p1', parts);
    audio.end(); // → p2（坏段）
    audio.fail(); // error 先到 → 跳到 p3
    rejectSecond(new Error('NotSupportedError')); // 随后 p2 的 play() 被拒：已过期
    await flush();
    expect(audio.played).toEqual(['/rec/p1.wav', '/rec/p2.wav', '/rec/p3.wav']);
    expect(last()?.playingId).toBe('p1');
  });

  it('play() 被拒（如浏览器不让自动播放）就停；再点同一条停；点别的条目换成它从头放', async () => {
    const { audio, player, last } = harness();
    audio.nextPlay = [() => Promise.reject(new Error('NotAllowedError'))];
    player.toggle('p1', parts);
    await flush();
    expect(last()).toEqual({ playingId: null, progress: 0 });

    player.toggle('p1', parts);
    player.toggle('p1', parts); // 再点 = 停
    expect(last()).toEqual({ playingId: null, progress: 0 });

    player.toggle('p1', parts);
    audio.end();
    player.toggle('u9'); // 换条目：单段，从头放
    expect(audio.played.at(-1)).toBe('/rec/u9.wav');
    expect(last()?.playingId).toBe('u9');
    audio.duration = 2;
    audio.time(1);
    expect(last()?.progress).toBe(0.5); // 单段按元素 duration 算
    audio.end();
    expect(last()).toEqual({ playingId: null, progress: 0 });
  });

  it('dispose 之后的回调不再改状态', () => {
    const { audio, player, states } = harness();
    player.toggle('p1', parts);
    const count = states.length;
    player.dispose();
    audio.end();
    audio.time(0.3);
    expect(states).toHaveLength(count);
  });
});
