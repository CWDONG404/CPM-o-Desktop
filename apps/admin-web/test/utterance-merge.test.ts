/**
 * 录音段显示时合并（store/utteranceMerge.ts）+ 回灌转写重建（store/hydrate.ts rebuildTranscript）：
 * - 用户 10-04 那场真实会话（packages/protocol/test-fixtures/session-981b43ae.json，只读导出，不含音频）：旧录音按 slot_eos 一拍一行，
 *   助手 53 行 → 8 个气泡（6 个回合，其中第 1 个回合被用户插话两次切成三段），5 行空文字行只贡献音频；
 * - 回放视图：对话页回灌按合并后的录音段切分 + 回合号 + 识别结果排到开口时刻 → 「AI 前半 → 用户 → AI 后半」；
 * - 合成用例：turn 优先于 unit 连续、用户行是边界、空文字行并进前一个、缺 unit 信息不合并、不改入参。
 */
import { describe, expect, it } from 'vitest';
import type { UtteranceItem, WireEventRecord } from '@cpmo/protocol';
import { rebuildTranscript } from '../src/store/hydrate';
import { segmentTurnDeltas } from '../src/store/turns';
import { findMergedByPart, mergeUtterances, playableParts } from '../src/store/utteranceMerge';
import fixture from '../../../packages/protocol/test-fixtures/session-981b43ae.json';

const utterances = fixture.utterances as UtteranceItem[];
const deltas = fixture.interactionDeltas as WireEventRecord[];

const ASSISTANT_TEXTS = [
  '好，二元一次方程组就是两个方程、两个未知数，比如 x 和 y。',
  '解法主要有两种：代入消元法和加减消元法。代入法是把一个方程里的一个未知数用另一个表示出来，',
  '再代进另一个方程；加减法是把两个方程相加或相减，消',
  '好，我拿画布给你演示一下代入消元和加减消元。',
  '还在办，第五轮了，正在准备画布，已经用了一百零六秒。',
  ' 画布重做了，这次简化了代码避免报错，不过标签和步骤暂时是英文，你先试试能不能正常显示，能用我再改回中文。',
  '好，我让它重新发一份。',
  ' 新画布发出来了，你可以用顶部标签切换代入法和加减法，点下一步逐步看解题过程，要是还看不到跟我说一声我换个方式。',
];

describe('mergeUtterances：用户这场的真实形态（旧录音一拍一行）', () => {
  const merged = mergeUtterances(utterances);

  it('59 行 → 14 条：6 条用户原样，53 行助手并成 8 条，没有空文字的助手条目', () => {
    expect(utterances).toHaveLength(59);
    expect(merged).toHaveLength(14);
    expect(merged.filter((item) => item.role === 'user')).toHaveLength(6);
    const assistant = merged.filter((item) => item.role === 'assistant');
    expect(assistant.map((item) => item.text)).toEqual(ASSISTANT_TEXTS);
    expect(assistant.map((item) => item.parts.length)).toEqual([5, 9, 5, 5, 5, 10, 3, 11]);
    expect(assistant.reduce((sum, item) => sum + item.parts.length, 0)).toBe(53);
    expect(assistant.some((item) => item.text.trim() === '')).toBe(false);
  });

  it('顺序与边界：用户插话处切开（AI 前半 → 用户 → AI 后半），时长累加、unit 区间取首尾、区间终点取最后一段', () => {
    expect(merged.map((item) => item.role)).toEqual([
      'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant',
      'user', 'assistant', 'assistant', 'user', 'assistant', 'assistant',
    ]);
    const first = merged[1]!;
    expect(first).toMatchObject({ id: 'abcc8d44-2df2-4582-90a2-7029feac9f53', unitFrom: 5, unitTo: 8, durationMs: 4_880, textSource: 'model', hasAudio: true });
    expect(first.endedAt).toBe(first.parts[4]!.startedAt + 1_000);
    // 空文字的最后一拍（660dcfe6，680ms）只贡献音频
    const canvas = merged[7]!;
    expect(canvas.parts.at(-1)).toMatchObject({ id: expect.stringMatching(/^660dcfe6/), durationMs: 680 });
    expect(canvas.durationMs).toBe(880 + 1_000 * 3 + 680);
    expect(canvas.unitTo).toBe(31);
  });

  it('组成段可按 id 反查、回放段只留有音频的', () => {
    const merged2 = mergeUtterances(utterances);
    const owner = findMergedByPart(merged2, '71fed7db-849b-48ea-bd66-1d29b2adf44a');
    expect(owner?.id).toBe('abcc8d44-2df2-4582-90a2-7029feac9f53');
    expect(playableParts(owner).map((part) => part.id.slice(0, 8))).toEqual(['abcc8d44', '885f88e1', '71fed7db', 'b061fb6b', '49d84bdb']);
    expect(playableParts(undefined)).toEqual([]);
  });
});

describe('rebuildTranscript：对话页回放视图（台账 transcript.delta + 录音段）', () => {
  it('用户这场：碎成一串的小气泡 → 14 个气泡，插话处「AI 前半 → 用户 → AI 后半」', () => {
    const entries = rebuildTranscript(deltas, utterances, Number.POSITIVE_INFINITY);
    expect(entries.map((entry) => entry.role)).toEqual([
      'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant',
      'user', 'assistant', 'assistant', 'user', 'assistant', 'assistant',
    ]);
    expect(entries.filter((entry) => entry.role === 'assistant').map((entry) => entry.text)).toEqual(ASSISTANT_TEXTS);
    // 用户插话排在开口时刻（录音段起点），不是识别结果到达的时刻
    const interjection = entries[2]!;
    expect(interjection).toMatchObject({ role: 'user', text: '我想用画布来看一下。', ts: utterances.find((u) => u.id.startsWith('0fa5e8ae'))!.startedAt });
    expect(entries[1]!.ts).toBeLessThan(interjection.ts);
    expect(entries[3]!.ts).toBeGreaterThan(interjection.ts);
  });

  it('对照：旧切分口径（录音段不合并、不看回合号、识别结果按到达时刻）是 45 个气泡，其中助手 39 个碎片', () => {
    const plain = deltas.map((record) => {
      const payload = JSON.parse(record.eventJson) as { role: 'assistant' | 'user'; text: string };
      return { role: payload.role, text: payload.text, ts: record.createdAt };
    });
    const before = segmentTurnDeltas(plain, utterances);
    expect(before).toHaveLength(45);
    expect(before.filter((turn) => turn.role === 'assistant')).toHaveLength(39);
    expect(before.slice(1, 5).map((turn) => turn.text)).toEqual(['好，二元一次方程组就是', '两个方程、两个', '未知数，比如', ' x 和 y。']);
    expect(rebuildTranscript(deltas, utterances, Number.POSITIVE_INFINITY)).toHaveLength(14);
  });

  it('换回合必分：同一组录音区间里回合号变了也另起气泡；同回合录音缺失也不按静默间隔切', () => {
    const wire = (text: string, ts: number, turn: number): WireEventRecord => ({
      sessionId: 'interaction-x', generation: 0, ordinal: ts, direction: 'down', eventType: 'transcript.delta',
      eventJson: JSON.stringify({ type: 'transcript.delta', role: 'assistant', text, turn }), sizeBytes: 0, createdAt: ts,
    });
    const entries = rebuildTranscript([wire('第一回合', 1_000, 1), wire('说完了。', 1_500, 1), wire('第二回合', 2_000, 2), wire('隔了很久', 9_000, 2)]);
    expect(entries.map((entry) => entry.text)).toEqual(['第一回合说完了。', '第二回合隔了很久']);
  });
});

describe('mergeUtterances：服务端按台账推出回合号之后', () => {
  const withTurns = utterances.map((row) => ({ ...row, turn: (fixture.inferredTurns as Record<string, number>)[row.id] ?? null }));

  it('用户这场：仍是 14 条、助手 8 段，文字与启发式一致（不比现在差）；每段都在同一个回合里', () => {
    const merged = mergeUtterances(withTurns);
    expect(merged).toHaveLength(14);
    const assistant = merged.filter((item) => item.role === 'assistant');
    expect(assistant.map((item) => item.text)).toEqual(ASSISTANT_TEXTS);
    expect(assistant.map((item) => item.turn)).toEqual([1, 1, 1, 2, 3, 4, 5, 6]);
    for (const item of assistant) {
      const turns = new Set(item.parts.map((part) => withTurns.find((row) => row.id === part.id)!.turn));
      expect([...turns]).toEqual([item.turn]);
    }
    expect(rebuildTranscript(deltas, withTurns, Number.POSITIVE_INFINITY).map((entry) => entry.text)).toEqual(
      rebuildTranscript(deltas, utterances, Number.POSITIVE_INFINITY).map((entry) => entry.text),
    );
  });

  const row = (id: string, startedAt: number, text: string, unit: number, turn: number | null): UtteranceItem => ({
    id, sessionId: 's', role: 'assistant', startedAt, durationMs: 1_000, text, textSource: text === '' ? 'none' : 'model', unitFrom: unit, unitTo: unit, turn, hasAudio: true, sampleRate: 24_000,
  });

  it('上一轮 turn_eos 紧接下一轮、unit 连续：有回合号 → 两段；没有回合号时 unit 连续启发式会并成一段（这正是要回合号的原因）', () => {
    const rows = [row('a', 0, '好的，', 1, 1), row('b', 1_000, '我去查。', 2, 1), row('c', 2_000, '查到了，', 3, 2), row('d', 3_000, '', 4, 2)];
    expect(mergeUtterances(rows).map((item) => [item.text, item.parts.length])).toEqual([['好的，我去查。', 2], ['查到了，', 2]]);
    const unknown = rows.map((item) => ({ ...item, turn: null }));
    expect(mergeUtterances(unknown).map((item) => item.text)).toEqual(['好的，我去查。查到了，']);
  });

  it('空文字行：下一回合开场的那一拍归下一段；回合末的音频尾巴（记成了新回合号、后面没有同回合的字）跟着上一段', () => {
    const leadIn = [row('a', 0, '上一轮说完了。', 1, 1), row('b', 1_000, '', 2, 2), row('c', 2_000, '新一轮。', 3, 2)];
    expect(mergeUtterances(leadIn).map((item) => item.parts.map((part) => part.id))).toEqual([['a'], ['b', 'c']]);
    const tail = [row('a', 0, '说完了。', 1, 1), row('b', 1_000, '', 2, 2), row('c', 9_000, '另一件事。', 9, 3)];
    expect(mergeUtterances(tail).map((item) => item.parts.map((part) => part.id))).toEqual([['a', 'b'], ['c']]);
  });
});

describe('mergeUtterances：合成用例', () => {
  const row = (over: Partial<UtteranceItem> & Pick<UtteranceItem, 'id' | 'role' | 'startedAt'>): UtteranceItem => ({
    sessionId: 's', durationMs: 1_000, text: 'x', textSource: over.role === 'user' ? 'asr' : 'model', unitFrom: null, unitTo: null, hasAudio: true, sampleRate: 24_000, ...over,
  });

  it('两行都带 turn：turn 相同才并（unit 连续也不并别的回合）；turn 相同但 unit 断开照样并', () => {
    const merged = mergeUtterances([
      row({ id: 'a', role: 'assistant', startedAt: 0, text: '一', unitFrom: 1, unitTo: 1, turn: 1 }),
      row({ id: 'b', role: 'assistant', startedAt: 1_000, text: '二', unitFrom: 2, unitTo: 2, turn: 2 }),
      row({ id: 'c', role: 'assistant', startedAt: 9_000, text: '三', unitFrom: 9, unitTo: 9, turn: 2 }),
    ]);
    expect(merged.map((item) => [item.text, item.parts.length])).toEqual([['一', 1], ['二三', 2]]);
  });

  it('用户行是边界；空文字行并进前一个助手条目；unit 断开或缺 unit 信息不并；输入乱序也按时间', () => {
    const input = [
      row({ id: 'u1', role: 'user', startedAt: 2_500, text: '插一句' }),
      row({ id: 'a2', role: 'assistant', startedAt: 3_000, text: '后半', unitFrom: 4, unitTo: 4 }),
      row({ id: 'a1', role: 'assistant', startedAt: 1_000, text: '前半', unitFrom: 1, unitTo: 2 }),
      row({ id: 'a3', role: 'assistant', startedAt: 4_000, text: '', textSource: 'none', unitFrom: 5, unitTo: 5, durationMs: 500 }),
      row({ id: 'a4', role: 'assistant', startedAt: 8_000, text: '新回合', unitFrom: 9, unitTo: 9 }),
      row({ id: 'a5', role: 'assistant', startedAt: 9_000, text: '缺 unit' }),
    ];
    const snapshot = JSON.stringify(input);
    const merged = mergeUtterances(input);
    expect(merged.map((item) => [item.id, item.text, item.durationMs])).toEqual([
      ['a1', '前半', 1_000],
      ['u1', '插一句', 1_000],
      ['a2', '后半', 1_500],
      ['a4', '新回合', 1_000],
      ['a5', '缺 unit', 1_000],
    ]);
    expect(JSON.stringify(input)).toBe(snapshot); // 不改入参
  });

  it('空文字行排在用户行之后（没有可并的前一个助手条目）：单独成条，文字来源随后接上的有字段补齐', () => {
    const merged = mergeUtterances([
      row({ id: 'u1', role: 'user', startedAt: 0 }),
      row({ id: 'a1', role: 'assistant', startedAt: 1_000, text: '', textSource: 'none', unitFrom: 3, unitTo: 3 }),
      row({ id: 'a2', role: 'assistant', startedAt: 2_000, text: '接着说', unitFrom: 4, unitTo: 4 }),
    ]);
    expect(merged.map((item) => [item.id, item.text, item.textSource, item.parts.length])).toEqual([
      ['u1', 'x', 'asr', 1],
      ['a1', '接着说', 'model', 2],
    ]);
  });
});
