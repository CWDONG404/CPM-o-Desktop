/**
 * 会话切换 · carryover 渲染：记忆块预算含包裹 / 时间标签 / 长期项行；最近原文按预算从旧到新裁、保尾；后台任务段封顶；
 * recent 复用上一代记忆块原样；上一代与本代记忆合并去重；事件上限按预算推。
 */
import { describe, expect, it } from 'vitest';
import {
  combineMemories,
  composeCarryover,
  maxEventsForBudget,
  renderDeltaBlock,
  renderEventLine,
  renderMemoryBlock,
  type CarryoverInput,
} from '../src/plugins/session-rotation/carryover';
import { DELTA_BLOCK_HEADER, MEMORY_BLOCK_FOOTER, MEMORY_BLOCK_HEADER } from '../src/plugins/session-rotation/constants';
import type { MemoryEvent, StructuredMemory, TimelineLine } from '../src/plugins/session-rotation/strategies/types';

const STARTED_AT = 1_700_000_000_000;

function ev(id: string, startSec: number, endSec: number, content: string, quotes: string[] = [], generation = 1): MemoryEvent {
  return { id, generation, title: `事件${id}`, content, startSec, endSec, quotes };
}

const memory: StructuredMemory = {
  summary: '用户和助手聊了周末出行与天气，期间委派查了机票。',
  events: [
    ev('a', 10, 60, '用户说周六想去杭州，让助手查天气。', ['周六去杭州']),
    ev('b', 120, 200, '模型回复：周六杭州多云转晴，二十二度。'),
    ev('c', 400, 460, '工具：查到上海到杭州高铁最早七点零五。', ['七点零五']),
    ev('d', 900, 960, '用户改口说还是周日去，让记得提醒。', ['周日', '提醒我'], 2),
  ],
  preferences: ['喜欢坐靠窗', '不要太早出发'],
  commitments: ['周日早上提醒出发'],
  openTopics: ['是否订回程票'],
};

const lines: TimelineLine[] = Array.from({ length: 10 }, (_, index) => ({
  ts: STARTED_AT + (1_000 + index) * 1_000,
  kind: index % 2 === 0 ? 'user_speech' : 'assistant',
  text: `第${index + 1}句话，内容是关于周末出行安排的讨论细节。`,
}));

function compose(over: Partial<CarryoverInput> = {}) {
  return composeCarryover({
    memory,
    deltaLines: lines,
    running: [],
    startedAt: STARTED_AT,
    spanEndSec: 1_100,
    currentGeneration: 2,
    config: { memoryMaxChars: 600, deltaMaxChars: 400, selectorTimeAlpha: 0.3, selectorProbeSec: 300 },
    ...over,
  });
}

describe('carryover 渲染', () => {
  it('整段以包裹头开始、以结束标尾；记忆字数含头尾；两段各自不超预算', () => {
    const result = compose();
    expect(result.text.startsWith(MEMORY_BLOCK_HEADER)).toBe(true);
    expect(result.text.endsWith(MEMORY_BLOCK_FOOTER)).toBe(true);
    expect(result.memoryChars).toBe(result.memoryText.length + 1 + MEMORY_BLOCK_FOOTER.length);
    expect(result.memoryChars).toBeLessThanOrEqual(600);
    expect(result.deltaChars).toBe(result.deltaText.length);
    expect(result.deltaChars).toBeLessThanOrEqual(400);
    expect(result.memoryText).toContain('总览：');
    expect(result.memoryText).toContain('用户偏好：喜欢坐靠窗；不要太早出发');
    expect(result.memoryText).toContain('承诺/待办：周日早上提醒出发');
    expect(result.memoryText).toContain('【00:10-01:00】事件a');
    expect(result.memoryText).toContain('（原话：「周六去杭州」）');
    expect(result.text).not.toContain('delegate_task');
    expect(result.selectedEvents.length).toBeGreaterThan(0);
    expect(result.trace.length).toBe(result.selectedEvents.length);
  });

  it('预算含格式文本：预算收紧时先丢长期项行再少选事件，整块仍不越界', () => {
    const roomy = compose({ config: { memoryMaxChars: 160, deltaMaxChars: 0, selectorTimeAlpha: 0.3, selectorProbeSec: 300 } });
    expect(roomy.memoryChars).toBeLessThanOrEqual(160);
    expect(roomy.memoryText).toContain('未完结话题'); // 固定部分 118 字放得下，剩余预算只够 1 条事件
    expect(roomy.selectedEvents).toHaveLength(1);
    const tight = compose({ config: { memoryMaxChars: 100, deltaMaxChars: 0, selectorTimeAlpha: 0.3, selectorProbeSec: 300 } });
    expect(tight.memoryChars).toBeLessThanOrEqual(100);
    expect(tight.memoryText).not.toContain('未完结话题'); // 从后往前丢：未完结 → 承诺
    expect(tight.memoryText).not.toContain('承诺/待办');
    expect(tight.memoryText).toContain('用户偏好');
    const block = renderMemoryBlock(memory, { budgetChars: 100, alpha: 0.3, probeSec: 300, spanEndSec: 1_100, currentGeneration: 2 });
    expect(block.text.length + 1 + MEMORY_BLOCK_FOOTER.length).toBeLessThanOrEqual(100);
  });

  it('事件行渲染：时间标签 + 标题 + 内容 + 原话', () => {
    expect(renderEventLine(ev('x', 65, 3725, '内容', ['原话一', '原话二']))).toBe('【01:05-1:02:05】事件x：内容（原话：「原话一」「原话二」）');
    expect(renderEventLine(ev('y', 0, 5, '内容'))).toBe('【00:00-00:05】事件y：内容');
  });

  it('最近原文：从新到旧装入预算、保尾；预算 0 不带；最后一行都放不下时截头保尾', () => {
    const result = compose({ config: { memoryMaxChars: 600, deltaMaxChars: 100, selectorTimeAlpha: 0.3, selectorProbeSec: 300 } });
    expect(result.deltaText.startsWith(DELTA_BLOCK_HEADER)).toBe(true);
    expect(result.deltaText.length).toBeLessThanOrEqual(100);
    expect(result.deltaText).toContain('第10句话');
    expect(result.deltaText).not.toContain('第1句话');
    expect(result.deltaText).toContain('- [16:49] 你：');
    expect(compose({ config: { memoryMaxChars: 600, deltaMaxChars: 0, selectorTimeAlpha: 0.3, selectorProbeSec: 300 } }).deltaText).toBe('');
    const long: TimelineLine[] = [{ ts: STARTED_AT + 5_000, kind: 'user_speech', text: '甲'.repeat(200) }];
    const clipped = renderDeltaBlock(long, STARTED_AT, 60);
    expect(clipped.length).toBeLessThanOrEqual(60);
    expect(clipped.split('\n')[1]?.startsWith('…')).toBe(true);
    expect(clipped.endsWith('甲')).toBe(true);
  });

  it('最近原文各类行：用户 / 你 / 工具调用 / 工具 / 后台任务', () => {
    const mixed: TimelineLine[] = [
      { ts: STARTED_AT + 1_000, kind: 'user_typed', text: '帮我查' },
      { ts: STARTED_AT + 2_000, kind: 'tool_call', name: 'web_search', text: 'web_search(杭州天气)' },
      { ts: STARTED_AT + 3_000, kind: 'tool_result', name: 'web_search', text: 'web_search → 多云' },
      { ts: STARTED_AT + 4_000, kind: 'task', taskId: 'task_9', text: '「查机票」结论：七点零五' },
    ];
    const block = renderDeltaBlock(mixed, STARTED_AT, 400);
    expect(block).toContain('- [00:01] 用户：帮我查');
    expect(block).toContain('- [00:02] 工具调用 web_search(杭州天气)');
    expect(block).toContain('- [00:03] 工具 web_search → 多云');
    expect(block).toContain('- [00:04] 后台任务 #task_9：「查机票」结论：七点零五');
  });

  it('后台任务段：进行中委派逐条列出（发起时刻），超过 5 条折叠', () => {
    const running = Array.from({ length: 7 }, (_, index) => ({ taskId: `task_${index}`, summary: `任务${index}`, startedAt: STARTED_AT + index * 60_000 }));
    const result = compose({ running });
    expect(result.tasksText).toContain('[后台任务] 进行中：');
    expect(result.tasksText).toContain('- #task_0 任务0（00:00 发起，仍在进行）');
    expect(result.tasksText).toContain('- 另有 2 项进行中');
    expect(result.tasksText).not.toContain('task_6');
  });

  it('recent：上一代记忆块原样复用，不重新选事件；什么都没有时整段为空', () => {
    const override = `${MEMORY_BLOCK_HEADER}\n总览：旧的`;
    const result = compose({ memoryTextOverride: override });
    expect(result.memoryText).toBe(override);
    expect(result.trace).toEqual([]);
    const empty = composeCarryover({ deltaLines: [], running: [], startedAt: STARTED_AT, spanEndSec: 0, currentGeneration: 1, config: { memoryMaxChars: 600, deltaMaxChars: 400, selectorTimeAlpha: 0.3, selectorProbeSec: 300 } });
    expect(empty.text).toBe('');
    expect(empty.memoryChars).toBe(0);
  });

  it('只有最近原文、没有记忆块时仍带包裹头尾（原文同样「仅作资料」）', () => {
    const result = composeCarryover({ deltaLines: lines.slice(-2), running: [], startedAt: STARTED_AT, spanEndSec: 0, currentGeneration: 1, config: { memoryMaxChars: 600, deltaMaxChars: 400, selectorTimeAlpha: 0.3, selectorProbeSec: 300 } });
    expect(result.text.startsWith(`${MEMORY_BLOCK_HEADER}\n${DELTA_BLOCK_HEADER}`)).toBe(true);
    expect(result.text.endsWith(MEMORY_BLOCK_FOOTER)).toBe(true);
    expect(result.memoryText).toBe('');
    expect(result.memoryChars).toBe(MEMORY_BLOCK_HEADER.length + 1 + MEMORY_BLOCK_FOOTER.length);
  });

  it('合并上一代与本代记忆：事件同池、总览取新、长期项新在前去重；事件上限按预算推', () => {
    const fresh: StructuredMemory = { summary: '新总览', events: [ev('n', 1_000, 1_010, '新事件')], preferences: ['不要太早出发', '要靠窗'], commitments: [], openTopics: ['是否订回程票'] };
    const merged = combineMemories(memory, fresh);
    expect(merged.summary).toBe('新总览');
    expect(merged.events.map((event) => event.id)).toEqual(['a', 'b', 'c', 'd', 'n']);
    expect(merged.preferences).toEqual(['不要太早出发', '要靠窗', '喜欢坐靠窗']);
    expect(merged.openTopics).toEqual(['是否订回程票']);
    expect(combineMemories(undefined, fresh)).toBe(fresh);
    expect(maxEventsForBudget(600)).toBe(8);
    expect(maxEventsForBudget(300)).toBe(4);
    expect(maxEventsForBudget(100)).toBe(3);
    expect(maxEventsForBudget(3_000)).toBe(20);
  });
});
