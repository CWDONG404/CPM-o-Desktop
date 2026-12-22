/**
 * spoken turn 切分纯函数单测（store/turns.ts）：
 * 实时收口（lane 离开 speak/listen）、回灌切分（utterance 区间权威、
 * 静默间隔兜底、角色切换必分）。
 */
import { describe, expect, it } from 'vitest';
import type { ReplayUtterance } from '../src/store/replay';
import {
  TURN_SILENCE_GAP_MS,
  closeTailTurn,
  finalizeTurns,
  segmentTurnDeltas,
  utteranceKeyForDelta,
  type TurnDelta,
} from '../src/store/turns';

const utt = (id: string, role: 'user' | 'assistant', startedAt: number, durationMs: number): ReplayUtterance => ({
  id,
  role,
  startedAt,
  durationMs,
  hasAudio: true,
});

const delta = (role: 'assistant' | 'user', text: string, ts: number): TurnDelta => ({ role, text, ts });

describe('closeTailTurn（实时收口）', () => {
  it('助手条目：lane 仍在 speak 不收口（原引用返回，不空换引用）', () => {
    const transcript = [{ role: 'assistant' as const, text: '说着' }];
    expect(closeTailTurn(transcript, 'speak')).toBe(transcript);
  });

  it('助手条目：lane 离开 speak（listen/think/tool_call）→ 尾条目落 closed', () => {
    for (const lane of ['listen', 'think', 'tool_call', 'muted']) {
      const result = closeTailTurn([{ role: 'assistant' as const, text: '说完了' }], lane);
      expect(result[0]?.closed).toBe(true);
    }
  });

  it('用户条目：lane 仍在 listen 不收口；离开 listen（模型想/说/静音）→ 收口', () => {
    const transcript = [{ role: 'user' as const, text: '我说' }];
    expect(closeTailTurn(transcript, 'listen')).toBe(transcript);
    for (const lane of ['speak', 'think', 'tool_call', 'muted']) {
      expect(closeTailTurn(transcript, lane)[0]?.closed).toBe(true);
    }
  });

  it('空转写/尾条目已收口 → 原引用返回', () => {
    const empty: Array<{ role: 'user'; closed?: boolean }> = [];
    expect(closeTailTurn(empty, 'listen')).toBe(empty);
    const settled = [{ role: 'assistant' as const, closed: true }];
    expect(closeTailTurn(settled, 'listen')).toBe(settled);
  });

  it('只动尾条目，前面的条目原样保留', () => {
    const result = closeTailTurn(
      [
        { role: 'user' as const, text: 'a', closed: true },
        { role: 'assistant' as const, text: 'b' },
      ],
      'listen',
    );
    expect(result.map((entry) => entry.closed)).toEqual([true, true]);
    expect(result[0]?.text).toBe('a');
  });
});

describe('finalizeTurns（会话结束兜底收口）', () => {
  it('尾条目无论 lane 一律收口；已收口原引用返回', () => {
    expect(finalizeTurns([{ role: 'assistant' as const, text: 'x' }])[0]?.closed).toBe(true);
    const settled = [{ role: 'user' as const, closed: true }];
    expect(finalizeTurns(settled)).toBe(settled);
  });
});

describe('utteranceKeyForDelta（增量 → 录音段归属）', () => {
  const utterances = [utt('u1', 'assistant', 0, 10_000), utt('u2', 'assistant', 12_000, 5_000)];

  it('区间内优先：长 turn 尾部增量不被邻段起点吸走', () => {
    // ts=8000 在 u1 [0,10000] 区间内，虽然离 u2 起点(12000)更近也归 u1
    expect(utteranceKeyForDelta({ role: 'assistant', ts: 8_000 }, utterances)).toBe('u1');
  });

  it('区间外按边缘距离取最近段（容差内）；超出容差 undefined', () => {
    expect(utteranceKeyForDelta({ role: 'assistant', ts: 11_500 }, utterances)).toBe('u2');
    expect(utteranceKeyForDelta({ role: 'assistant', ts: 40_000 }, utterances)).toBeUndefined();
  });

  it('角色不符不参与归属', () => {
    expect(utteranceKeyForDelta({ role: 'user', ts: 1_000 }, utterances)).toBeUndefined();
  });
});

describe('segmentTurnDeltas（回灌切分）', () => {
  it('角色切换必开新 turn（同角色小间隔合并）', () => {
    const turns = segmentTurnDeltas([
      delta('assistant', '今天', 1_000),
      delta('assistant', '天气不错。', 2_000),
      delta('user', '明天呢？', 3_000),
      delta('assistant', '明天有雨。', 4_000),
    ]);
    expect(turns.map((turn) => [turn.role, turn.text])).toEqual([
      ['assistant', '今天天气不错。'],
      ['user', '明天呢？'],
      ['assistant', '明天有雨。'],
    ]);
    // turn 起点 = 首条增量时刻
    expect(turns.map((turn) => turn.ts)).toEqual([1_000, 3_000, 4_000]);
  });

  it('无 utterance 时静默切分：间隔超过 TURN_SILENCE_GAP_MS 开新 turn', () => {
    const turns = segmentTurnDeltas([
      delta('assistant', '第一段。', 1_000),
      delta('assistant', '还是第一段。', 1_000 + TURN_SILENCE_GAP_MS),
      delta('assistant', '第二段。', 1_000 + TURN_SILENCE_GAP_MS * 2 + 1),
    ]);
    expect(turns.map((turn) => turn.text)).toEqual(['第一段。还是第一段。', '第二段。']);
  });

  it('utterance 区间是权威边界：同段内大间隔合并、异段小间隔切分', () => {
    const utterances = [utt('u1', 'assistant', 0, 10_000), utt('u2', 'assistant', 10_500, 5_000)];
    const turns = segmentTurnDeltas(
      [
        delta('assistant', 'A1', 100),
        // 与上一条隔 8s（> 静默阈值），但同属 u1 区间 → 不切
        delta('assistant', 'A2', 8_100),
        // 与上一条只隔 3s，但已进入 u2 区间 → 切
        delta('assistant', 'B1', 11_000),
      ],
      utterances,
    );
    expect(turns.map((turn) => turn.text)).toEqual(['A1A2', 'B1']);
  });

  it('归属缺失一侧退化为静默切分（utterance 覆盖不全时不误合并）', () => {
    const utterances = [utt('u1', 'assistant', 0, 1_000)];
    const turns = segmentTurnDeltas(
      [
        delta('assistant', 'A', 500),
        // 无归属（离 u1 区间超容差），与上一条间隔 > 阈值 → 切
        delta('assistant', 'B', 500 + 8_000),
      ],
      utterances,
    );
    expect(turns.map((turn) => turn.text)).toEqual(['A', 'B']);
  });

  it('空输入 → 空列表', () => {
    expect(segmentTurnDeltas([])).toEqual([]);
  });
});
