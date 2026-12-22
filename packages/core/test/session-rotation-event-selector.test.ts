/**
 * 会话切换 · 事件选择（gain/cost 贪心 + 时间探针覆盖）：预算不超、不截断、α=0 退化为纯价值、探针补齐早期事件、trace 形状。
 */
import { describe, expect, it } from 'vitest';
import { eventValue, hitsCommitment, selectEvents, type SelectorInput } from '../src/plugins/session-rotation/event-selector';
import type { MemoryEvent } from '../src/plugins/session-rotation/strategies/types';

function ev(id: string, startSec: number, endSec: number, cost: number, extra: Partial<MemoryEvent> = {}): MemoryEvent {
  return { id, generation: 1, title: id, content: 'x'.repeat(cost), startSec, endSec, quotes: [], ...extra };
}

function input(events: MemoryEvent[], over: Partial<SelectorInput> = {}): SelectorInput {
  return {
    events,
    budgetChars: 100,
    alpha: 0,
    probeSec: 300,
    spanStartSec: 0,
    spanEndSec: 700,
    currentGeneration: 2,
    commitments: [],
    cost: (event) => event.content.length,
    ...over,
  };
}

describe('事件选择', () => {
  it('预算不超、事件不截断（放不下的整条跳过，宁可用不满）', () => {
    const events = [ev('a', 0, 10, 50), ev('b', 20, 30, 50), ev('c', 40, 50, 50), ev('d', 60, 70, 50), ev('e', 80, 90, 30)];
    const result = selectEvents(input(events, { budgetChars: 120 }));
    expect(result.usedChars).toBeLessThanOrEqual(120);
    expect(result.selected.length).toBe(2);
    for (const picked of result.selected) expect(events).toContain(picked); // 原对象，没有被改写 / 截断
    expect(selectEvents(input(events, { budgetChars: 0 })).selected).toEqual([]);
    expect(selectEvents(input([], { budgetChars: 100 })).selected).toEqual([]);
  });

  it('α=0 退化为纯价值排序：有原话 +1、本代 +0.5、命中承诺 +1，同价按成本比与起点', () => {
    const events = [
      ev('plain', 0, 10, 50),
      ev('quoted', 0, 10, 50, { quotes: ['周五三点'] }),
      ev('current', 0, 10, 50, { generation: 2 }),
    ];
    const selector = input(events, { budgetChars: 100 });
    expect(eventValue(events[1]!, selector, 0, 10)).toBeCloseTo(3, 5);
    expect(eventValue(events[2]!, selector, 0, 10)).toBeCloseTo(2.5, 5);
    expect(eventValue(events[0]!, selector, 0, 10)).toBeCloseTo(2, 5);
    const result = selectEvents(selector);
    expect(result.selected.map((event) => event.id).sort()).toEqual(['current', 'quoted']);
    expect(result.trace.every((entry) => entry.stage === 'value')).toBe(true);
  });

  it('命中承诺 / 待办：共享 ≥ 4 字连续片段', () => {
    const event = ev('e', 0, 1, 10, { content: '用户要求明天九点提醒我开会' });
    expect(hitsCommitment(event, ['提醒我开会'])).toBe(true);
    expect(hitsCommitment(event, ['订机票'])).toBe(false);
    expect(hitsCommitment(event, [])).toBe(false);
  });

  it('时间探针补齐早期事件：价值阶段只装得下最新的，覆盖阶段把早期空白补上', () => {
    const events = [
      ev('early', 0, 60, 50),
      ev('mid', 300, 360, 50, { quotes: ['一个'] }),
      ev('late', 600, 660, 50, { quotes: ['两个'], generation: 2 }),
    ];
    const result = selectEvents(input(events, { budgetChars: 150, alpha: 0.5 }));
    const stages = Object.fromEntries(result.trace.map((entry) => [entry.eventId, entry.stage]));
    expect(stages.late).toBe('value');
    expect(stages.early).toBe('time');
    expect(stages.mid).toBe('time');
    expect(result.trace.findIndex((entry) => entry.eventId === 'early')).toBeLessThan(result.trace.findIndex((entry) => entry.eventId === 'mid'));
    expect(result.selected.map((event) => event.id)).toEqual(['early', 'mid', 'late']); // 输出按时间排序
  });

  it('覆盖阶段收益 ≤ 0 即停：探针都已覆盖时不再花预算', () => {
    const events = [ev('a', 0, 700, 40), ev('b', 100, 200, 40)];
    const result = selectEvents(input(events, { budgetChars: 100, alpha: 0.6 })); // 价值阶段预算 40：只装 a（覆盖全区间）
    expect(result.selected.map((event) => event.id)).toEqual(['a']);
  });

  it('trace：每步 eventId / gain / cost / cumulative，cumulative 单调且等于已用字数', () => {
    const events = [ev('a', 0, 10, 30, { quotes: ['q'] }), ev('b', 300, 310, 30), ev('c', 600, 610, 30)];
    const result = selectEvents(input(events, { budgetChars: 100, alpha: 0.3 }));
    let running = 0;
    for (const entry of result.trace) {
      running += entry.cost;
      expect(entry.cumulative).toBe(running);
      expect(entry.gain).toBeGreaterThan(0);
      expect(['value', 'time']).toContain(entry.stage);
    }
    expect(running).toBe(result.usedChars);
    expect(result.usedChars).toBeLessThanOrEqual(100);
  });
});
