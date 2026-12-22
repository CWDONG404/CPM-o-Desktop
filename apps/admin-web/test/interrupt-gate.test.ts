/**
 * 打断闸门（store/interruptGate.ts）：打断后残留音频丢弃（回合号规则 + 旧服务端回退规则）、
 * 转写按回合切分、被打断回合的残留文字丢弃、气泡标「已打断」并收口；活动流透传 interrupted。
 */
import { describe, expect, it } from 'vitest';
import {
  INITIAL_INTERRUPT_GATE,
  appendTranscriptDelta,
  gateAudio,
  interruptLocally,
  interruptedByServer,
  markTurnInterrupted,
  noteTurn,
  onUnitLane,
  type GateTranscriptDelta,
  type GateTranscriptEntry,
  type InterruptGate,
} from '../src/store/interruptGate';
import { buildActivityFeed } from '../src/store/activity';

/** 依次喂音频回合号，返回每块是否入播放队列与最终闸门。 */
function feedAudio(gate: InterruptGate, turns: Array<number | undefined>): { gate: InterruptGate; played: boolean[] } {
  const played: boolean[] = [];
  let current = gate;
  for (const turn of turns) {
    const verdict = gateAudio(current, turn);
    current = verdict.gate;
    played.push(verdict.play);
  }
  return { gate: current, played };
}

interface Entry extends GateTranscriptEntry {
  id: number;
}

function makeAppender() {
  let id = 0;
  return (transcript: Entry[], delta: GateTranscriptDelta, gate: InterruptGate): Entry[] =>
    appendTranscriptDelta(transcript, delta, gate, (fields) => {
      id += 1;
      return { id, ...fields };
    });
}

describe('残留音频丢弃：回合号规则', () => {
  it('本地打断：丢弃最近回合（含之前）的残留，新回合正常播放', () => {
    const before = feedAudio(INITIAL_INTERRUPT_GATE, [1, 2, 2]);
    expect(before.played).toEqual([true, true, true]);
    const gate = interruptLocally(before.gate);
    expect(gate.droppedTurn).toBe(2);
    expect(feedAudio(gate, [2, 1, 2, 3, 3]).played).toEqual([false, false, false, true, true]);
  });

  it('服务端宣告打断：droppedTurn = max(已有, interruptedTurn)；还没听到的被打断回合也丢', () => {
    const heard = feedAudio(INITIAL_INTERRUPT_GATE, [4]).gate;
    const gate = interruptedByServer(heard, 5);
    expect(gate.droppedTurn).toBe(5);
    expect(feedAudio(gate, [5, 5, 6]).played).toEqual([false, false, true]);
    // 迟到的旧回合号不会把 droppedTurn 拉低
    expect(interruptedByServer(gate, 3).droppedTurn).toBe(5);
  });

  it('服务端不带 interruptedTurn → 退回最近见到的回合号；回合号缺省时 noteTurn 不变', () => {
    const gate = interruptedByServer(noteTurn(INITIAL_INTERRUPT_GATE, 7), undefined);
    expect(gate.droppedTurn).toBe(7);
    expect(noteTurn(gate, undefined)).toBe(gate);
    expect(feedAudio(gate, [7, 8]).played).toEqual([false, true]);
  });

  it('带回合号的音频不受旧服务端回退闸影响（lane 还在 speak 也照常放新回合）', () => {
    const gate = interruptLocally(feedAudio(INITIAL_INTERRUPT_GATE, [1]).gate);
    expect(gate.holdUntilNonSpeak).toBe(true);
    expect(feedAudio(onUnitLane(gate, 'speak'), [2]).played).toEqual([true]);
  });
});

describe('残留音频丢弃：旧服务端回退（audio.out 不带 turn）', () => {
  it('打断后丢弃，speak 拍继续丢，直到一个 lane≠speak 的 unit.tick 才放行', () => {
    const start = feedAudio(INITIAL_INTERRUPT_GATE, [undefined, undefined]);
    expect(start.played).toEqual([true, true]);
    let gate = interruptedByServer(start.gate, undefined);
    expect(gate.droppedTurn).toBeUndefined();
    expect(feedAudio(gate, [undefined]).played).toEqual([false]);
    gate = onUnitLane(gate, 'speak');
    expect(feedAudio(gate, [undefined]).played).toEqual([false]);
    gate = onUnitLane(gate, 'listen');
    expect(gate.holdUntilNonSpeak).toBe(false);
    expect(feedAudio(gate, [undefined, undefined]).played).toEqual([true, true]);
    // 闸已开时再来 lane 变化原引用返回（每拍不换对象）
    expect(onUnitLane(gate, 'think')).toBe(gate);
  });
});

describe('转写：按回合切分 + 残留丢弃', () => {
  it('助手回合号变了另起新气泡（旧尾收口），同回合并入', () => {
    const append = makeAppender();
    let transcript: Entry[] = [];
    transcript = append(transcript, { role: 'assistant', text: '你好', turn: 1 }, INITIAL_INTERRUPT_GATE);
    transcript = append(transcript, { role: 'assistant', text: '，在的', turn: 1 }, INITIAL_INTERRUPT_GATE);
    transcript = append(transcript, { role: 'assistant', text: '新话题', turn: 2 }, INITIAL_INTERRUPT_GATE);
    expect(transcript.map((entry) => [entry.text, entry.turn, entry.closed === true])).toEqual([
      ['你好，在的', 1, true],
      ['新话题', 2, false],
    ]);
  });

  it('被打断回合的残留文字丢弃（原引用返回），新回合文字照常', () => {
    const append = makeAppender();
    const gate = interruptedByServer(INITIAL_INTERRUPT_GATE, 3);
    const transcript: Entry[] = [{ id: 1, role: 'assistant', text: '我来查一下', turn: 3, closed: true, interrupted: true }];
    expect(append(transcript, { role: 'assistant', text: '天气', turn: 3 }, gate)).toBe(transcript);
    const next = append(transcript, { role: 'assistant', text: '好的', turn: 4 }, gate);
    expect(next.map((entry) => entry.text)).toEqual(['我来查一下', '好的']);
  });

  it('旧服务端：回退闸合上时不带回合号的助手文字也丢；用户文字不受影响', () => {
    const append = makeAppender();
    const gate = interruptLocally(INITIAL_INTERRUPT_GATE);
    const transcript: Entry[] = [{ id: 1, role: 'assistant', text: '前半句', closed: true, interrupted: true }];
    expect(append(transcript, { role: 'assistant', text: '后半句' }, gate)).toBe(transcript);
    expect(append(transcript, { role: 'user', text: '等一下' }, gate).map((entry) => entry.role)).toEqual(['assistant', 'user']);
    expect(append(transcript, { role: 'assistant', text: '新回合' }, onUnitLane(gate, 'listen'))).toHaveLength(2);
  });
});

describe('markTurnInterrupted：被打断回合的气泡标「已打断」并收口', () => {
  const base: Entry[] = [
    { id: 1, role: 'assistant', text: '上一轮', turn: 1, closed: true },
    { id: 2, role: 'user', text: '嗯', closed: true },
    { id: 3, role: 'assistant', text: '这一轮说到一半', turn: 2 },
  ];

  it('按回合号找气泡；未收口即标并收口', () => {
    const next = markTurnInterrupted(base, 2, false);
    expect(next[2]).toMatchObject({ interrupted: true, closed: true });
    expect(next[0]).toBe(base[0]);
    expect(markTurnInterrupted(next, 2, true)).toBe(next); // 已标过不重复
  });

  it('早已说完（已收口）且本地没有残留音频在播 → 不误标；仍在播 → 标', () => {
    expect(markTurnInterrupted(base, 1, false)).toBe(base);
    expect(markTurnInterrupted(base, 1, true)[0]).toMatchObject({ interrupted: true });
  });

  it('该回合还没出字（找不到同回合气泡，尾气泡是别的回合）→ 不标', () => {
    expect(markTurnInterrupted(base, 9, true)).toBe(base);
  });

  it('旧服务端（无回合号 / 气泡不带回合号）→ 退回尾部助手气泡；尾部是用户条目时不标', () => {
    const legacy: Entry[] = [{ id: 1, role: 'assistant', text: '说着呢' }];
    expect(markTurnInterrupted(legacy, undefined, false)[0]).toMatchObject({ interrupted: true, closed: true });
    expect(markTurnInterrupted(legacy, 4, false)[0]).toMatchObject({ interrupted: true });
    const userTail: Entry[] = [...legacy, { id: 2, role: 'user', text: '停' }];
    expect(markTurnInterrupted(userTail, undefined, true)).toBe(userTail);
  });
});

describe('活动流透传「已打断」', () => {
  it('interrupted 条目在 utterance 上带 interrupted，其余不带', () => {
    const feed = buildActivityFeed({
      transcript: [
        { id: 1, role: 'assistant', text: '说到一半', ts: 1, closed: true, interrupted: true },
        { id: 2, role: 'assistant', text: '新回合', ts: 2 },
      ],
      delegationEvents: [],
      messagesByDelegation: {},
      interrupts: [],
    });
    expect(feed.map((item) => (item.kind === 'utterance' ? [item.text, item.interrupted === true, item.open === true] : null))).toEqual([
      ['说到一半', true, false],
      ['新回合', false, true],
    ]);
  });
});
