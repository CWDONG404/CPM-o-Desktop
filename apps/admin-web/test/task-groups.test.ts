import { beforeAll, describe, expect, it } from 'vitest';
import type { SessionListItem } from '@cpmo/protocol';
import { groupTasks, subtasksByParent, topLevelTasks } from '../src/store/taskGroups';
import type { TaskSummary } from '../src/types/api';
import { sessionDayLabel } from '../src/api/sessions';
import { describeChannels, describeRequest } from '../src/store/sessionPrefs';
import { useLocaleStore } from '../src/i18n/locale';

// 日期分组 / 通道描述按界面语言出文案；node 环境 navigator 是 en，断言中文前先钉住语言
beforeAll(() => useLocaleStore.getState().setPreference('zh-CN'));

const NOW = 1_700_000_000_000;
const session = (sessionId: string, startedAt: number, status = 'closed'): SessionListItem => ({
  sessionId, inputMode: 'duplex', modelState: 'listen', toolCallCount: 0, firstReplyMs: 0, startedAt, endedAt: startedAt + 60_000, durationMs: 60_000, unitCount: 60, utteranceCount: 2, forkPath: 'root', status, pinned: false, title: '', titleSource: '', groupId: 'default', archived: false,
});
const task = (id: string, status: TaskSummary['status'], createdAt: number, sessionId?: string): TaskSummary => ({ id, request: id, mode: 'default', status, rounds: 1, createdAt, updatedAt: createdAt, pendingSends: 0, openPipes: 0, ...(sessionId !== undefined ? { sessionId } : {}) });
/** 定时任务到点发起的：不挂会话，来源 origin={kind:'cron', jobId}。 */
const cronTask = (id: string, status: TaskSummary['status'], createdAt: number, jobId = 'cron_ab12cd34'): TaskSummary => ({ ...task(id, status, createdAt), origin: { kind: 'cron', jobId } });

describe('groupTasks', () => {
  it('当前会话置顶，后台继续其次，孤儿任务垫底', () => {
    const groups = groupTasks(
      [task('a', 'done', NOW - 5000, 's-old'), task('b', 'running', NOW - 4000, 's-cont'), task('c', 'done', NOW - 1000, 's-cur'), task('d', 'done', NOW - 500)],
      [session('s-old', NOW - 90_000), session('s-cont', NOW - 60_000), session('s-cur', NOW - 10_000, 'active')],
      's-cur',
    );
    expect(groups.map((group) => group.kind)).toEqual(['current', 'continuing', 'closed', 'orphan']);
    expect(groups[1]?.meta).toContain('让后台做完');
    expect(groups[3]?.tasks.map((item) => item.id)).toEqual(['d']);
  });
  it('组内任务新→旧', () => {
    const groups = groupTasks([task('a', 'done', NOW - 5000, 's'), task('b', 'done', NOW - 1000, 's')], [session('s', NOW - 9000)], undefined);
    expect(groups[0]?.tasks.map((item) => item.id)).toEqual(['b', 'a']);
  });
  it('子任务折叠到父任务下：父任务在列表里时不单独成行；父任务不在（被筛掉）时照常成行', () => {
    const parent = task('p', 'running', NOW - 5000, 's');
    const child1 = { ...task('c1', 'done', NOW - 4000, 's'), mode: 'subtask', parentTaskId: 'p' };
    const child2 = { ...task('c2', 'running', NOW - 3000, 's'), mode: 'subtask', parentTaskId: 'p' };
    const groups = groupTasks([parent, child1, child2], [session('s', NOW - 9000)], undefined);
    expect(groups[0]?.tasks.map((item) => item.id)).toEqual(['p']);
    expect(subtasksByParent([child2, parent, child1]).get('p')?.map((item) => item.id)).toEqual(['c1', 'c2']);
    // 「只看失败」之类筛掉父任务后：子任务单独成行（界面打「子任务」标签、链回父任务）
    const failedOnly = groupTasks([{ ...child1, status: 'failed' as const }], [session('s', NOW - 9000)], undefined);
    expect(failedOnly[0]?.tasks.map((item) => item.id)).toEqual(['c1']);
    expect(topLevelTasks([parent, child1, child2]).map((item) => item.id)).toEqual(['p']);
  });
  it('定时任务到点发起的（不挂会话、origin.kind=cron）单独成组：排在会话组之后、通用「自动化 / 对外接口触发」组之前', () => {
    const groups = groupTasks(
      [
        task('api', 'done', NOW - 100),
        cronTask('daily-old', 'done', NOW - 8000),
        task('a', 'done', NOW - 5000, 's-old'),
        cronTask('daily-new', 'running', NOW - 200),
        task('c', 'running', NOW - 1000, 's-cur'),
      ],
      [session('s-old', NOW - 90_000), session('s-cur', NOW - 10_000, 'active')],
      's-cur',
    );
    expect(groups.map((group) => group.key)).toEqual(['s-cur', 's-old', '__cron', '__orphan']);
    expect(groups.map((group) => group.kind)).toEqual(['current', 'closed', 'orphan', 'orphan']);
    const cronGroup = groups[2]!;
    expect(cronGroup).toMatchObject({ title: '定时任务', meta: '到点自动发起 · 不属于任何语音会话', kind: 'orphan' });
    expect(cronGroup.sessionId).toBeUndefined();
    // 组内照样新→旧；通用孤儿组只剩真正的对外接口 / 其他自动化
    expect(cronGroup.tasks.map((item) => item.id)).toEqual(['daily-new', 'daily-old']);
    expect(groups[3]).toMatchObject({ key: '__orphan', title: '自动化 / 对外接口触发', meta: '不属于任何语音会话' });
    expect(groups[3]?.tasks.map((item) => item.id)).toEqual(['api']);
  });
  it('只有定时任务时只出「定时任务」一组；定时任务派出的子任务照样折叠在父任务下；挂了会话的仍按会话归组', () => {
    const parent = cronTask('p', 'running', NOW - 5000);
    const child: TaskSummary = { ...cronTask('c1', 'done', NOW - 4000), mode: 'subtask', parentTaskId: 'p' };
    const onlyCron = groupTasks([parent, child], [], undefined);
    expect(onlyCron.map((group) => group.key)).toEqual(['__cron']);
    expect(onlyCron[0]?.tasks.map((item) => item.id)).toEqual(['p']);
    // 父任务被筛掉：子任务单独成行；子任务带着 origin（沿用父任务来源）时仍落在「定时任务」组
    // （分组只看任务自己的字段——core 的 runSubtask 若不给子任务带 origin，它会落进通用孤儿组）
    expect(groupTasks([child], [], undefined).map((group) => [group.key, group.tasks.map((item) => item.id)])).toEqual([['__cron', ['c1']]]);
    // origin 不改会话归组：带 sessionId 的进会话组
    const withSession: TaskSummary = { ...cronTask('x', 'done', NOW - 3000), sessionId: 's' };
    expect(groupTasks([withSession], [session('s', NOW - 9000)], undefined).map((group) => group.key)).toEqual(['s']);
  });
});

describe('sessionDayLabel', () => {
  it('今天 / 昨天 / 更早', () => {
    expect(sessionDayLabel(NOW, NOW)).toBe('今天');
    expect(sessionDayLabel(NOW - 86_400_000, NOW)).toBe('昨天');
    expect(sessionDayLabel(NOW - 5 * 86_400_000, NOW)).toMatch(/^\d{1,2}-\d{2}$/);
  });
});

describe('session request mapping', () => {
  it('视频勾选 → mode=video；工具调用 → fc', () => {
    expect(describeRequest({ video: false, fc: true })).toBe('mode=audio · fc=on');
    expect(describeRequest({ video: true, fc: false })).toBe('mode=video · fc=off');
    expect(describeChannels({ text: true, video: true, fc: true })).toBe('文本+语音+视频 · 工具调用');
    expect(describeChannels({ text: false, video: false, fc: false })).toBe('语音');
  });
});
