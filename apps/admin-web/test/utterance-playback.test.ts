/**
 * 话语气泡 ▶ 放哪几段（store/utteranceMerge.ts planEntryPlayback），用户 10-04 那场（只读导出夹具）：
 * - 回放页：session_transcript 一回合一条，被用户插话切开的后半段没有自己的条目 → 本回合那条 ▶ 依次连播整个回合
 *   （第 1 回合 19 段，不再只放前半段）；回合号推不出（台账已清理）时按时间归属，结果相同；
 * - 对话页回放视图：插话处已切成「AI 前半 / AI 后半」两条 → 各放各的；
 * - 别的回合的组（没有条目）不并进来；打字条目没有录音。
 */
import { describe, expect, it } from 'vitest';
import type { SessionTranscriptItem, UtteranceItem, WireEventRecord } from '@cpmo/protocol';
import { rebuildTranscript } from '../src/store/hydrate';
import { conversationFromTranscript } from '../src/store/replayData';
import { mergeUtterances, planEntryPlayback, type PlaybackEntry } from '../src/store/utteranceMerge';
import fixture from '../../../packages/protocol/test-fixtures/session-981b43ae.json';

const turns = fixture.inferredTurns as Record<string, number>;
const raw = fixture.utterances as UtteranceItem[];
const withTurns = raw.map((row) => ({ ...row, turn: turns[row.id] ?? null }));
const deltas = fixture.interactionDeltas as WireEventRecord[];
const sessionTranscript = fixture.sessionTranscript as SessionTranscriptItem[];

/** 某回合全部助手行（时间序）的 id。 */
const turnRowIds = (turn: number): string[] => raw.filter((row) => row.role === 'assistant' && turns[row.id] === turn).map((row) => row.id);

describe('回放页（session_transcript 一回合一条）', () => {
  const entries = conversationFromTranscript(sessionTranscript).transcript as PlaybackEntry[];
  const assistant = entries.filter((entry) => entry.role === 'assistant');

  it('12 条（助手 6 条，正好 6 个回合）；第 1 回合那条的 ▶ 依次连播全部 19 段（含插话之后的两截），其余回合各自整轮', () => {
    expect(entries).toHaveLength(12);
    expect(assistant).toHaveLength(6);
    const plan = planEntryPlayback(entries, mergeUtterances(withTurns));
    assistant.forEach((entry, index) => {
      expect(plan.get(entry.id)?.parts.map((part) => part.id), entry.text.slice(0, 12)).toEqual(turnRowIds(index + 1));
    });
    expect(plan.get(assistant[0]!.id)?.parts).toHaveLength(19);
    // 用户条目各放各的一段
    for (const entry of entries.filter((item) => item.role === 'user')) expect(plan.get(entry.id)?.parts).toHaveLength(1);
  });

  it('回合号推不出（台账已清理，turn 全是 null）：按时间归属，连播结果相同', () => {
    const plan = planEntryPlayback(entries, mergeUtterances(raw));
    expect(assistant.map((entry) => plan.get(entry.id)?.parts.length)).toEqual([19, 5, 5, 10, 3, 11]);
  });
});

describe('对话页回放视图（插话处已切成前后两条）', () => {
  it('第 1 回合三条各放各的（5 / 9 / 5 段），不重复连播', () => {
    const entries = rebuildTranscript(deltas, withTurns, Number.POSITIVE_INFINITY).map((entry) => ({ ...entry, id: `u-${entry.id}` }));
    const plan = planEntryPlayback(entries, mergeUtterances(withTurns));
    const lengths = entries.filter((entry) => entry.role === 'assistant').map((entry) => plan.get(entry.id)?.parts.length);
    expect(lengths).toEqual([5, 9, 5, 5, 5, 10, 3, 11]);
  });
});

describe('边界', () => {
  const utt = (id: string, role: 'assistant' | 'user', startedAt: number, text: string, turn: number | null): UtteranceItem => ({
    id, sessionId: 's', role, startedAt, durationMs: 1_000, text, textSource: role === 'user' ? 'asr' : 'model', unitFrom: null, unitTo: null, turn, hasAudio: true, sampleRate: role === 'user' ? 16_000 : 24_000,
  });

  it('没有条目的组属于别的回合 → 不并进上一回合那条；打字条目没有录音', () => {
    const merged = mergeUtterances([utt('a1', 'assistant', 0, '第一回合。', 1), utt('u1', 'user', 2_000, '嗯', null), utt('a2', 'assistant', 3_000, '另一回合只有声', 2)]);
    const plan = planEntryPlayback(
      [
        { id: 'e1', role: 'assistant', ts: 0 },
        { id: 'typed', role: 'user', ts: 2_000, source: 'typed' },
      ],
      merged,
    );
    expect(plan.get('e1')?.parts.map((part) => part.id)).toEqual(['a1']);
    expect(plan.has('typed')).toBe(false);
  });
});
