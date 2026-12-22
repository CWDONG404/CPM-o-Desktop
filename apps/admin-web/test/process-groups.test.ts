/**
 * 过程组分组纯函数（store/processGroups.ts）：想→派合并、同 delegationId 一组、交错话语不拆委派组、
 * 缺芯片兜底、状态 / 步数 / 耗时 / 结论、id 稳定、时间分隔线不入组且会切开思考。
 */
import { describe, expect, it } from 'vitest';
import type { BrainTaskProgress, DelegationUpdateStatus } from '@cpmo/protocol';
import type { ActivityBackstage, ActivityDelegated, ActivityEntry, ActivityReturned, ActivityThink, ActivityUtterance } from '../src/store/activity';
import { groupProcess, isProcessItem, thinkCount, type ProcessGroup } from '../src/store/processGroups';

const think = (id: number, ts: number, text = `想${id}`, open = false): ActivityThink => ({ kind: 'think', id: `t-${id}`, ts, text, ...(open ? { open: true } : {}) });
const say = (id: number, ts: number, role: 'user' | 'assistant' = 'user'): ActivityUtterance => ({ kind: 'utterance', id: `u-${id}`, ts, role, text: `话${id}` });
const chip = (d: string, ts: number, summary = `任务 ${d}`): ActivityDelegated => ({ kind: 'delegated', id: `d-${d}`, ts, delegationId: d, summary });
const back = (d: string, seq: number, ts: number, msgKind = 'tool_call', content = `第${seq}条`, progress?: BrainTaskProgress): ActivityBackstage => ({
  kind: 'backstage',
  id: `m-${d}-${seq}`,
  ts,
  delegationId: d,
  msgKind,
  content,
  ...(progress !== undefined ? { progress } : {}),
});
const ret = (d: string, ts: number, status: ActivityReturned['status'] = 'done', summary = `结论 ${d}`, afterEnd = false): ActivityReturned => ({
  kind: 'returned',
  id: `r-${d}`,
  ts,
  delegationId: d,
  summary,
  status,
  ...(afterEnd ? { afterEnd: true as const } : {}),
});
const gap = (ts: number): ActivityEntry => ({ kind: 'timegap', id: `tg-${ts}`, ts, dayChanged: false });
const statuses = (pairs: Array<[string, DelegationUpdateStatus]>): Map<string, DelegationUpdateStatus> => new Map(pairs);
const groupsOf = (entries: ReturnType<typeof groupProcess>): ProcessGroup[] => entries.filter((entry): entry is ProcessGroup => entry.kind === 'process');

describe('groupProcess', () => {
  it('想→派：紧邻的思考并入其后新建的委派组；同 delegationId 的芯片 / 中间消息 / 返回标记一组，位置在首条', () => {
    const entries = groupProcess(
      [say(1, 1_000), think(1, 2_000, '先确定城市'), chip('d1', 2_500, '查天气'), say(2, 2_800, 'assistant'), back('d1', 1, 3_000), back('d1', 2, 4_000, 'tool_result', '[web_search] 晴'), ret('d1', 6_000, 'done', '北京晴 22℃'), say(3, 7_000)],
      statuses([['d1', 'done']]),
      10_000,
    );
    expect(entries.map((entry) => entry.kind)).toEqual(['utterance', 'process', 'utterance', 'utterance']);
    const group = groupsOf(entries)[0]!;
    expect(group).toMatchObject({ id: 'g-d1', ts: 2_000, endTs: 6_000, delegationId: 'd1', title: '查天气', status: 'done', live: false, elapsedMs: 4_000 });
    expect(group.steps.map((step) => step.id)).toEqual(['t-1', 'm-d1-1', 'm-d1-2']);
    expect(group.lastStep?.id).toBe('m-d1-2');
    expect(group.conclusion).toEqual({ summary: '北京晴 22℃', status: 'done', afterEnd: false });
    expect(thinkCount(group)).toBe(1);
  });

  it('交错的话语不拆委派组：后到的中间消息并入上方的组，不在流尾另起行', () => {
    const entries = groupProcess([chip('d1', 1_000), say(1, 1_500), back('d1', 1, 2_000), say(2, 2_500), back('d1', 2, 3_000)], statuses([['d1', 'running']]), 5_000);
    expect(entries.map((entry) => entry.kind)).toEqual(['process', 'utterance', 'utterance']);
    const group = groupsOf(entries)[0]!;
    expect(group.steps).toHaveLength(2);
    expect(group).toMatchObject({ status: 'running', live: true, endTs: 3_000, elapsedMs: 4_000 });
  });

  it('200 条截断丢了芯片：以首条中间消息建组，标题按 titleOf 补；没有状态也没有返回标记时按 running', () => {
    const [withTitle] = groupsOf(groupProcess([back('d2', 7, 1_000), ret('d2', 2_000, 'failed', '连不上')], new Map(), 9_000, { titleOf: (id) => `原话 ${id}` }));
    expect(withTitle).toMatchObject({ id: 'g-d2', ts: 1_000, title: '原话 d2', status: 'failed', live: false, elapsedMs: 1_000 });
    expect(withTitle!.conclusion).toMatchObject({ status: 'failed', summary: '连不上' });
    const [noStatus] = groupsOf(groupProcess([back('d3', 1, 1_000)], new Map(), 4_000));
    expect(noStatus).toMatchObject({ title: '', status: 'running', live: true, elapsedMs: 3_000 });
  });

  it('连续思考自成一组；被话语切开的思考各成一组；open 的思考组 live=thinking，收口的为 idle', () => {
    const entries = groupProcess([think(1, 1_000), think(2, 1_500), say(1, 2_000), think(3, 3_000, '还在想', true)], new Map(), 5_000);
    expect(entries.map((entry) => entry.kind)).toEqual(['process', 'utterance', 'process']);
    const [first, second] = groupsOf(entries);
    expect(first).toMatchObject({ id: 'g-think-t-1', ts: 1_000, endTs: 1_500, status: 'idle', live: false, thinkingOpen: false });
    expect(first!.steps).toHaveLength(2);
    expect(first!.delegationId).toBeUndefined();
    expect(second).toMatchObject({ id: 'g-think-t-3', status: 'thinking', live: true, thinkingOpen: true });
  });

  it('思考后面先来的是已有组的后续消息：思考继续等，并入其后新建的委派组', () => {
    const entries = groupProcess([chip('d1', 1_000), think(1, 2_000), back('d1', 1, 2_100), chip('d2', 2_200)], statuses([['d1', 'running'], ['d2', 'queued']]), 3_000);
    expect(entries.map((entry) => entry.kind)).toEqual(['process', 'process']);
    const [first, second] = groupsOf(entries);
    expect(first!.steps.map((step) => step.id)).toEqual(['m-d1-1']);
    expect(second).toMatchObject({ id: 'g-d2', ts: 2_000, status: 'queued', live: true });
    expect(second!.steps.map((step) => step.id)).toEqual(['t-1']);
  });

  it('时间分隔线不入组，且把思考与其后的委派切开', () => {
    const entries = groupProcess([think(1, 1_000), gap(400_000), chip('d1', 400_000)], statuses([['d1', 'running']]), 500_000);
    expect(entries.map((entry) => entry.kind)).toEqual(['process', 'timegap', 'process']);
    expect(groupsOf(entries).map((group) => group.id)).toEqual(['g-think-t-1', 'g-d1']);
  });

  it('状态：latestStatusById 优先于返回标记；cancelling 仍 live；终态耗时按返回标记时刻，live 按 now', () => {
    const items = [chip('d1', 1_000), back('d1', 1, 2_000), ret('d1', 3_000, 'done')];
    expect(groupsOf(groupProcess(items, statuses([['d1', 'cancelling']]), 9_000))[0]).toMatchObject({ status: 'cancelling', live: true, elapsedMs: 8_000 });
    expect(groupsOf(groupProcess(items, new Map(), 9_000))[0]).toMatchObject({ status: 'done', live: false, elapsedMs: 2_000 });
    expect(groupsOf(groupProcess([chip('d1', 1_000)], statuses([['d1', 'queued']]), 1_500))[0]).toMatchObject({ status: 'queued', live: true, elapsedMs: 500, steps: [] });
  });

  it('摘要字段：最新结构化进度、最后一步、未口播标记；非过程项原样保留', () => {
    const progress: BrainTaskProgress = { round: 3, maxRounds: 8, phase: 'tool', tool: 'web_search', elapsedMs: 12_000, ts: 3_000, subtasks: { total: 2, done: 1 } };
    const card: ActivityEntry = { kind: 'card', id: 'c-1', ts: 2_500, card: { type: 'text', title: '卡' } as never };
    const entries = groupProcess([chip('d1', 1_000), back('d1', 1, 2_000, 'progress', '第 2 轮', { ...progress, round: 2 }), card, back('d1', 2, 3_000, 'progress', '第 3 轮', progress), back('d1', 3, 3_500, 'tool_result', '[web_search] 晴'), ret('d1', 4_000, 'done', '晴', true)], statuses([['d1', 'done']]), 9_000);
    expect(entries.map((entry) => entry.kind)).toEqual(['process', 'card']);
    const group = groupsOf(entries)[0]!;
    expect(group.progress).toEqual(progress);
    expect(group.lastStep?.id).toBe('m-d1-3');
    expect(group.conclusion).toEqual({ summary: '晴', status: 'done', afterEnd: true });
  });

  it('id 与锚点稳定：后到的中间消息不改组 id / ts；isProcessItem 只认四种过程项', () => {
    const before = groupsOf(groupProcess([think(1, 900), chip('d1', 1_000), back('d1', 1, 2_000)], statuses([['d1', 'running']]), 3_000))[0]!;
    const after = groupsOf(groupProcess([think(1, 900), chip('d1', 1_000), back('d1', 1, 2_000), back('d1', 2, 8_000)], statuses([['d1', 'running']]), 9_000))[0]!;
    expect([after.id, after.ts]).toEqual([before.id, before.ts]);
    expect(after.endTs).toBe(8_000);
    expect(isProcessItem(think(1, 1))).toBe(true);
    expect(isProcessItem(chip('d', 1))).toBe(true);
    expect(isProcessItem(back('d', 1, 1))).toBe(true);
    expect(isProcessItem(ret('d', 1))).toBe(true);
    expect(isProcessItem(say(1, 1))).toBe(false);
    expect(isProcessItem(gap(1))).toBe(false);
  });
});
