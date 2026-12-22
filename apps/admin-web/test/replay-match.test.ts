/**
 * 口播回放关联纯函数单测（store/replay.ts matchUtterance）：
 * 角色过滤、时间窗（±5s 容差 + 段时长）、多候选取起点差最近、无候选 undefined。
 */
import { describe, expect, it } from 'vitest';
import { REPLAY_MATCH_TOLERANCE_MS, matchUtterance, type ReplayUtterance } from '../src/store/replay';

const utt = (partial: Partial<ReplayUtterance> & Pick<ReplayUtterance, 'id' | 'startedAt'>): ReplayUtterance => ({
  role: 'user',
  durationMs: 2_000,
  hasAudio: true,
  ...partial,
});

const T0 = 1_700_000_000_000;

describe('matchUtterance', () => {
  it('时间窗内同角色命中；条目落在段时长内也算', () => {
    const list = [utt({ id: 'u1', startedAt: T0 })];
    expect(matchUtterance({ role: 'user', ts: T0 + 300 }, list)?.id).toBe('u1');
    // 段中途（startedAt + durationMs 内）
    expect(matchUtterance({ role: 'user', ts: T0 + 1_800 }, list)?.id).toBe('u1');
    // 容差边界内（收段/落库延迟）
    expect(matchUtterance({ role: 'user', ts: T0 - REPLAY_MATCH_TOLERANCE_MS }, list)?.id).toBe('u1');
  });

  it('角色不一致不命中；窗外不命中', () => {
    const list = [utt({ id: 'u1', startedAt: T0 })];
    expect(matchUtterance({ role: 'assistant', ts: T0 }, list)).toBeUndefined();
    expect(matchUtterance({ role: 'user', ts: T0 + 2_000 + REPLAY_MATCH_TOLERANCE_MS + 1 }, list)).toBeUndefined();
    expect(matchUtterance({ role: 'user', ts: T0 - REPLAY_MATCH_TOLERANCE_MS - 1 }, list)).toBeUndefined();
  });

  it('多候选取起点差最近者（相邻分段不串段）', () => {
    const list = [
      utt({ id: 'u1', startedAt: T0 }),
      utt({ id: 'u2', startedAt: T0 + 3_000 }),
      utt({ id: 'a1', startedAt: T0 + 3_100, role: 'assistant' }),
    ];
    expect(matchUtterance({ role: 'user', ts: T0 + 1_200 }, list)?.id).toBe('u1');
    expect(matchUtterance({ role: 'user', ts: T0 + 2_600 }, list)?.id).toBe('u2');
    expect(matchUtterance({ role: 'assistant', ts: T0 + 3_050 }, list)?.id).toBe('a1');
  });

  it('空列表 undefined；hasAudio=false 仍返回（禁用态由 UI 判定）', () => {
    expect(matchUtterance({ role: 'user', ts: T0 }, [])).toBeUndefined();
    const noAudio = [utt({ id: 'u1', startedAt: T0, hasAudio: false })];
    expect(matchUtterance({ role: 'user', ts: T0 }, noAudio)?.hasAudio).toBe(false);
  });
});
