/**
 * 中间语音球的选片状态机（components/coding/orb/bubbleClips.ts）：状态 → 素材，一次性素材播完接下一段，入场 / 你说话那段不被打断。
 */
import { describe, expect, it } from 'vitest';
import { BUBBLE_CLIPS, intentOf, nextBubblePlay, nextCheckAt, type BubbleIntent, type BubblePlay } from '../src/components/coding/orb/bubbleClips';

/** 依次喂 [时刻, 意图]，返回每步的 [素材, 是否从头播]。 */
function run(steps: Array<[number, BubbleIntent]>): Array<[string, boolean]> {
  let play: BubblePlay | undefined;
  return steps.map(([at, intent]) => {
    const next = nextBubblePlay(play, intent, at);
    const restarted = next.seq !== play?.seq;
    play = next;
    return [next.clip, restarted];
  });
}

describe('语音球选片', () => {
  it('状态 → 意图：没开 / 出错待机，连接中入场，在听 / 你在说用开麦素材，静音与别处通话用呼吸', () => {
    expect(intentOf('idle')).toBe('idle');
    expect(intentOf('error')).toBe('idle');
    expect(intentOf('connecting')).toBe('start');
    expect(intentOf('listening')).toBe('listen');
    expect(intentOf('userSpeaking')).toBe('user');
    expect(intentOf('speaking')).toBe('speak');
    expect(intentOf('delegating')).toBe('think');
    expect(intentOf('muted')).toBe('rest');
    expect(intentOf('following')).toBe('rest');
  });

  it('开会话：入场播满 2.2 s 才换（中途就绪也不打断），之后进开麦思考循环；结束回待机', () => {
    expect(run([[0, 'idle'], [100, 'start'], [600, 'listen'], [2_300, 'listen'], [5_000, 'idle']])).toEqual([
      ['idle', true],
      ['start', true],
      ['start', false],
      ['mic-think', true],
      ['idle', true],
    ]);
  });

  it('一直连接中：入场播完接问候呼吸；入场中途结束会话立刻回待机', () => {
    expect(run([[0, 'start'], [2_200, 'start'], [9_000, 'start']])).toEqual([
      ['start', true],
      ['greet', true],
      ['greet', false],
    ]);
    expect(run([[0, 'start'], [500, 'idle']])).toEqual([
      ['start', true],
      ['idle', true],
    ]);
  });

  it('MiniCPM-o 5.5 在说 / 在想：一次性素材到点还在说 / 想就重播；换状态立刻切', () => {
    expect(run([[0, 'listen'], [10, 'speak'], [3_210, 'speak'], [4_000, 'think'], [6_600, 'think'], [7_000, 'listen']])).toEqual([
      ['mic-think', true],
      ['speak', true],
      ['speak', true],
      ['think', true],
      ['think', true],
      ['mic-think', true],
    ]);
  });

  it('你在说：开麦讲话不被短暂的「在听」打断，播完回开麦思考；再开口重新弹一下；MiniCPM-o 5.5 插话立刻切', () => {
    expect(run([[0, 'listen'], [100, 'user'], [900, 'listen'], [1_500, 'user'], [8_100, 'listen'], [9_000, 'user'], [9_500, 'speak']])).toEqual([
      ['mic-think', true],
      ['mic-speak', true],
      ['mic-speak', false],
      ['mic-speak', false],
      ['mic-think', true],
      ['mic-speak', true],
      ['speak', true],
    ]);
    // 一直在说超过 8 s：接开麦思考，之后回到「在听」不重播
    expect(run([[0, 'user'], [8_000, 'user'], [9_000, 'listen']])).toEqual([
      ['mic-speak', true],
      ['mic-think', true],
      ['mic-think', false],
    ]);
  });

  it('通话中途重连（又进连接中）不重播入场，改呼吸；静音用呼吸', () => {
    expect(run([[0, 'listen'], [100, 'start'], [200, 'rest']])).toEqual([
      ['mic-think', true],
      ['greet', true],
      ['greet', false],
    ]);
  });

  it('到点检查：一次性素材给结束时刻，循环素材不用', () => {
    const play = nextBubblePlay(undefined, 'speak', 1_000);
    expect(nextCheckAt(play)).toBe(1_000 + BUBBLE_CLIPS.speak.durationMs);
    expect(nextCheckAt(nextBubblePlay(undefined, 'idle', 0))).toBeUndefined();
  });
});
