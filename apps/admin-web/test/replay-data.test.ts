/**
 * 回放页数据层（store/replayData.ts + api/history.ts + api/wire.ts 翻页）：
 * - transcript 行 → 话语（带来源）/ 思考 / 系统提示，超长分行拼回；
 * - task-events → 按任务分组（seq 去重升序），与任务台账、wire 委派事件三路合并；wire 没记录时合成芯片，
 *   终态没上过 wire 的补返回标记；
 * - 任务过程按任务回落台账（P2-4）：哪些任务要补（taskEventsIncomplete / tasksNeedingLedger）、怎么合并
 *   （mergeLedgerTaskEvents：seq 撞号的两条不同消息都留、同一条只留一份、按时刻升序）；
 * - 「未口播」（P2-5）：会话结束后才落终态 / 重启中断的任务（settledAfterEndOf）；
 * - 收尾状态：只有本窗口连着才「进行中」，僵尸会话「已中断」且时长按最后一次活动；
 * - 翻页取全量：transcript / task-events 按 after 游标、wire 按 sinceOrdinal、委派消息按 seq——去掉 300 拍 / 2000 行上限；
 *   任务台账按会话 / 父任务翻库（已移出内存台账的老任务也拿得全），与内存任务列表合并（sessionTasksOf）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrainTaskMessage, DelegationUpdateMessage, SessionTaskEventItem, SessionTranscriptItem, WireEventRecord } from '@cpmo/protocol';
// 时间轴组件经 UnitTimeline 间接载入会话 store（dev 调试口载入时碰 window）：先摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop, location: { protocol: 'http:', host: '127.0.0.1', search: '' } };
});

import {
  buildReplayTasks,
  chipEvents,
  conversationFromTranscript,
  delegationStatusOf,
  groupTaskEvents,
  hasConversation,
  lastActivityOf,
  latestDelegations,
  LIVE_ACTIVITY_WINDOW_MS,
  mergeLedgerTaskEvents,
  replayLiveness,
  sessionTasksOf,
  settledAfterEndOf,
  taskEventsIncomplete,
  tasksNeedingLedger,
} from '../src/store/replayData';
import { drainPages, fetchAllDelegationMessages, fetchSessionTaskEvents, fetchSessionTranscript, HISTORY_PAGE_LIMIT } from '../src/api/history';
import { fetchAllWireEvents, WIRE_PAGE_LIMIT } from '../src/api/wire';
import { fetchAllTaskPages } from '../src/api/admin';
import { rebuildTranscript, rebuildUnits } from '../src/store/hydrate';
import { buildActivityFeed } from '../src/store/activity';
import { timelineRuns } from '../src/components/replay/ReplayTimeline';
import { processEntries } from '../src/components/replay/TaskProcess';
import type { TaskSummary } from '../src/types/api';
import { mockApi, pageAfter, pageSinceOrdinal, type MockApi } from './helpers/mockApi';

const tr = (id: number, role: SessionTranscriptItem['role'], source: SessionTranscriptItem['source'], text: string, extra: Partial<SessionTranscriptItem> = {}): SessionTranscriptItem => ({ id, seq: id, ts: 1_000 * id, role, source, text, ...extra });
const ev = (id: number, taskId: string, seq: number, kind: string, content = `c${id}`): SessionTaskEventItem =>
  ({ id, taskId, sessionId: 'sess_1', seq, role: 'assistant', kind, content, iteration: 1, ts: 10_000 + id }) as SessionTaskEventItem;
const task = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary => ({ id, request: `请求 ${id}`, mode: 'auto', status: 'done', rounds: 3, createdAt: 5_000, updatedAt: 9_000, sessionId: 'sess_1', pendingSends: 0, openPipes: 0, ...extra });
const update = (delegationId: string, status: DelegationUpdateMessage['status'], ts: number): DelegationUpdateMessage => ({ type: 'delegation.update', delegationId, status, summary: `摘要 ${delegationId}`, ts });
/** 一条任务中间消息（接口 / 台账同形状）。 */
const msg = (taskId: string, seq: number, kind: string, content: string, ts: number, extra: Partial<BrainTaskMessage> = {}): BrainTaskMessage =>
  ({ seq, taskId, role: kind === 'tool_result' ? 'tool' : 'assistant', kind, content, iteration: 1, ts, ...extra }) as BrainTaskMessage;
/** 进度快照（phase=failed 且 seq=1：升级后重启时 brain 给被收口的老任务补的那一条）。 */
const progressMsg = (taskId: string, seq: number, phase: NonNullable<BrainTaskMessage['progress']>['phase'], ts: number, note = '服务重启，任务中断'): BrainTaskMessage =>
  msg(taskId, seq, 'progress', `第 2/8 轮 · ${note}`, ts, { progress: { round: 2, maxRounds: 8, phase, note, elapsedMs: 5_000, ts } });

let api: MockApi | undefined;
afterEach(() => {
  api?.restore();
  api = undefined;
});

describe('conversationFromTranscript', () => {
  it('分三路：话语（用户带来源）/ 思考 / 系统提示；助手不挂来源；按 id 升序；空文本跳过', () => {
    const result = conversationFromTranscript([
      tr(3, 'assistant', 'model', '好的，帮你看看。'),
      tr(1, 'user', 'asr', '帮我订周三的会'),
      tr(2, 'think', 'think', '先查日程'),
      tr(4, 'user', 'typed', '改成周四'),
      tr(5, 'system', 'notice', '语音模型连接已断开'),
      tr(6, 'assistant', 'model', ''),
    ]);
    expect(result.transcript).toEqual([
      { id: 'tr-1', role: 'user', text: '帮我订周三的会', ts: 1_000, closed: true, source: 'asr' },
      { id: 'tr-3', role: 'assistant', text: '好的，帮你看看。', ts: 3_000, closed: true },
      { id: 'tr-4', role: 'user', text: '改成周四', ts: 4_000, closed: true, source: 'typed' },
    ]);
    expect(result.thinks).toEqual([{ id: 'tr-2', ts: 2_000, text: '先查日程' }]);
    expect(result.notices).toEqual([{ id: 'tr-5', ts: 5_000, text: '语音模型连接已断开' }]);
    expect(hasConversation(result)).toBe(true);
    expect(hasConversation(conversationFromTranscript([]))).toBe(false);
  });

  it('服务端把超长单段分了行（meta.truncated）：同角色同来源同回合拼回一条', () => {
    const result = conversationFromTranscript([
      tr(1, 'assistant', 'model', '第一段', { turnId: 't1', meta: { truncated: true } }),
      tr(2, 'assistant', 'model', '第二段', { turnId: 't1', meta: { truncated: true } }),
      tr(3, 'assistant', 'model', '第三段', { turnId: 't1' }),
      tr(4, 'assistant', 'model', '下一回合', { turnId: 't2' }),
    ]);
    expect(result.transcript.map((entry) => entry.text)).toEqual(['第一段第二段第三段', '下一回合']);
  });
});

describe('任务分组', () => {
  it('groupTaskEvents：按任务分组、seq 去重升序', () => {
    const grouped = groupTaskEvents([ev(1, 'a', 2, 'tool_call'), ev(2, 'b', 1, 'thinking'), ev(3, 'a', 1, 'progress'), ev(4, 'a', 2, 'tool_call', '重发的同一条')]);
    expect(grouped.a?.map((item) => [item.seq, item.content])).toEqual([
      [1, 'c3'],
      [2, '重发的同一条'],
    ]);
    expect(grouped.b?.map((item) => item.kind)).toEqual(['thinking']);
  });

  it('buildReplayTasks：台账 ∪ 事件 ∪ wire 委派三路合并，按发起时刻升序；标题 / 状态逐级兜底', () => {
    const eventsByTask: Record<string, BrainTaskMessage[]> = { b: [ev(9, 'b', 1, 'progress')], c: [ev(10, 'c', 1, 'answer')] };
    const tasks = buildReplayTasks({
      sessionTasks: [task('a', { createdAt: 3_000, status: 'running', updatedAt: 4_000 })],
      eventsByTask,
      delegationEvents: [update('b', 'running', 1_000), update('b', 'done', 2_000)],
    });
    expect(tasks.map((item) => item.id)).toEqual(['b', 'a', 'c']);
    expect(tasks[0]).toMatchObject({ id: 'b', title: '摘要 b', status: 'done', active: false, createdAt: 1_000, endedAt: 2_000 });
    expect(tasks[1]).toMatchObject({ id: 'a', title: '请求 a', status: 'running', active: true, rounds: 3 });
    expect(tasks[1]?.endedAt).toBeUndefined();
    expect(tasks[2]).toMatchObject({ id: 'c', title: 'c', status: 'running', createdAt: 10_010 });
  });

  it('buildReplayTasks：show_card 卡片 / 大段内容块按 delegationId 归入对应任务（时间升序）', () => {
    const tasks = buildReplayTasks({
      sessionTasks: [task('a'), task('b', { createdAt: 6_000 })],
      eventsByTask: {},
      delegationEvents: [],
      cards: [
        { type: 'delegation.card', delegationId: 'a', card: { type: 'text', title: 'A2', lines: ['x'], emoji: null, tone: null }, ts: 8_000 },
        { type: 'delegation.card', card: { type: 'text', title: '无归属', lines: ['x'], emoji: null, tone: null }, ts: 7_000 },
      ] as never,
      contentBlocks: [{ type: 'content.block', delegationId: 'a', seq: 1, block: { kind: 'markdown', blockId: 'blk_a', title: 'A1', subtitle: null, language: 'markdown', body: 'x', lineCount: 1, charCount: 1, truncated: false }, ts: 7_500 }] as never,
    });
    expect(tasks[0]?.artifacts.map((item) => [item.kind, item.ts])).toEqual([
      ['contentBlock', 7_500],
      ['card', 8_000],
    ]);
    expect(tasks[1]?.artifacts).toEqual([]);
  });

  it('chipEvents：wire 有记录的原样用；没有的按台账合成（发起 running + 终态）', () => {
    const tasks = buildReplayTasks({ sessionTasks: [task('a', { createdAt: 5_000, updatedAt: 9_000, status: 'failed' }), task('b', { createdAt: 6_000 })], eventsByTask: {}, delegationEvents: [] });
    const wire = [update('b', 'running', 6_100), update('b', 'done', 7_000)];
    const chips = chipEvents(tasks, wire);
    expect(chips.map((chip) => [chip.delegationId, chip.status, chip.ts])).toEqual([
      ['a', 'running', 5_000],
      ['b', 'running', 6_100],
      ['b', 'done', 7_000],
      ['a', 'failed', 9_000],
    ]);
    expect(latestDelegations(tasks).map((item) => [item.delegationId, item.status])).toEqual([
      ['a', 'failed'],
      ['b', 'done'],
    ]);
    // 与 store/taskStop toDelegationStatus 同口径：cancelling 正在停止、destroyed 记已停止；未知按失败
    expect(['pending', 'waiting_tool', 'paused', 'cancelling', 'destroyed', 'cancelled', 'weird'].map(delegationStatusOf)).toEqual([
      'queued',
      'running',
      'running',
      'cancelling',
      'cancelled',
      'cancelled',
      'failed',
    ]);
  });

  it('buildReplayTasks：带上停止原因与前台脱钩；cancelling 仍算进行中（没有结束时刻）', () => {
    const tasks = buildReplayTasks({
      sessionTasks: [
        task('a', { status: 'cancelled', cancelReason: 'voice', frontDetached: true, error: '用户口头取消了任务' }),
        task('b', { status: 'cancelling', cancelReason: 'user_stop', createdAt: 6_000 }),
        task('c', { status: 'failed', cancelReason: 'restart', createdAt: 7_000, error: '服务重启，任务中断' }),
      ],
      eventsByTask: {},
      delegationEvents: [],
    });
    expect(tasks[0]).toMatchObject({ id: 'a', status: 'cancelled', cancelReason: 'voice', frontDetached: true, active: false, endedAt: 9_000 });
    expect(tasks[1]).toMatchObject({ id: 'b', status: 'cancelling', cancelReason: 'user_stop', active: true });
    expect(tasks[1]?.endedAt).toBeUndefined();
    expect(tasks[2]).toMatchObject({ id: 'c', status: 'failed', cancelReason: 'restart' });
    expect(latestDelegations(tasks).map((item) => item.status)).toEqual(['cancelled', 'cancelling', 'failed']);
  });

  it('buildReplayTasks：子任务（parentTaskId，过程事件沿用父任务会话号）折叠到父任务下，不作为顶层任务、不出芯片', () => {
    const tasks = buildReplayTasks({
      sessionTasks: [
        task('parent', { createdAt: 5_000 }),
        task('child_b', { parentTaskId: 'parent', mode: 'subtask', createdAt: 6_500 }),
        task('child_a', { parentTaskId: 'parent', mode: 'subtask', createdAt: 6_000, status: 'failed', error: '子任务超时' }),
        // 父任务不在本会话里（被筛掉 / 台账查不到）：照常成行，带 parentTaskId 由界面标「子任务」
        task('orphan', { parentTaskId: 'gone', mode: 'subtask', createdAt: 7_000 }),
      ],
      eventsByTask: groupTaskEvents([ev(1, 'parent', 1, 'tool_call'), ev(2, 'child_a', 1, 'tool_result'), ev(3, 'child_b', 1, 'tool_call')]),
      delegationEvents: [update('parent', 'running', 5_000), update('parent', 'done', 9_000)],
    });
    expect(tasks.map((item) => item.id)).toEqual(['parent', 'orphan']);
    expect(tasks[0]!.subtasks?.map((item) => [item.id, item.status, item.events.length])).toEqual([
      ['child_a', 'failed', 1],
      ['child_b', 'done', 1],
    ]);
    expect(tasks[0]!.subtasks?.every((item) => item.parentTaskId === 'parent')).toBe(true);
    expect(tasks[1]).toMatchObject({ id: 'orphan', parentTaskId: 'gone' });
    expect(tasks[1]!.subtasks).toBeUndefined();
    // 芯片 / 最新态只认顶层任务（子任务从不出对话页任务卡）
    expect(chipEvents(tasks, []).map((item) => item.delegationId)).not.toContain('child_a');
    expect(latestDelegations(tasks).map((item) => item.delegationId)).toEqual(['parent', 'orphan']);
  });

  it('conversationFromTranscript：转写里被打断收束的助手段（meta.interrupted）带上「已打断」', () => {
    const { transcript } = conversationFromTranscript([
      tr(1, 'assistant', 'model', '我来查一', { meta: { interrupted: true } }),
      tr(2, 'assistant', 'model', '好的'),
      tr(3, 'user', 'asr', '等等', { meta: { interrupted: true } }),
    ]);
    expect(transcript.map((entry) => [entry.text, entry.interrupted === true])).toEqual([
      ['我来查一', true],
      ['好的', false],
      ['等等', false],
    ]);
  });
});

describe('任务过程按任务回落台账（P2-4）', () => {
  it('taskEventsIncomplete：没有事件 / 开头缺了（最早 seq > 1）/ 最早一条就是终态进度（重启补的那条）→ 不完整；正常落库的完整', () => {
    expect(taskEventsIncomplete(undefined)).toBe(true);
    expect(taskEventsIncomplete([])).toBe(true);
    // 升级前的老任务被重启收口：库里只有 brain 补的那条 failed 进度（seq=1）
    expect(taskEventsIncomplete([progressMsg('t', 1, 'failed', 50_000)])).toBe(true);
    // 单任务超上限被裁掉开头（乱序给也按最小 seq 判）
    expect(taskEventsIncomplete([msg('t', 202, 'tool_result', 'r', 2_020), msg('t', 201, 'tool_call', 'q', 2_010)])).toBe(true);
    // 正常落库：seq 1 起、最早一条是过程事件（心跳进度 / 工具调用……），结尾的终态进度不影响
    expect(taskEventsIncomplete([msg('t', 1, 'tool_call', 'q', 1_000), msg('t', 2, 'tool_result', 'r', 1_100), progressMsg('t', 3, 'done', 1_200, '完成')])).toBe(false);
    expect(taskEventsIncomplete([progressMsg('t', 1, 'thinking', 1_000, '思考中'), progressMsg('t', 2, 'failed', 2_000)])).toBe(false);
  });

  it('tasksNeedingLedger：按任务判断（不按会话一刀切），只看 wire 里有委派记录的任务；都完整 / 没有 wire 记录 → 空（不拉台账）', () => {
    const api = groupTaskEvents([
      ev(1, 'full', 1, 'tool_call'),
      ev(2, 'full', 2, 'answer'),
      ev(3, 'trimmed', 201, 'tool_result'),
      // 子任务：过程沿用父任务的会话号进了接口，但从不上 wire——它不完整也不该触发拉台账
      ev(4, 'sub', 3, 'tool_call'),
    ]);
    api.restarted = [progressMsg('restarted', 1, 'failed', 50_000)];
    const wire = [update('full', 'running', 1_000), update('full', 'done', 2_000), update('restarted', 'running', 3_000), update('legacy', 'running', 4_000), update('legacy', 'done', 5_000), update('trimmed', 'running', 6_000)];
    // full 有接口事件也不再「一个有事件就整会话不回落」：legacy（接口没有）/ restarted（只有重启补的那条）/ trimmed（开头缺了）各自要补
    expect(tasksNeedingLedger(api, wire)).toEqual(['legacy', 'restarted', 'trimmed']);
    expect(tasksNeedingLedger(api, wire.filter((item) => item.delegationId === 'full'))).toEqual([]);
    expect(tasksNeedingLedger({}, [])).toEqual([]);
  });

  it('mergeLedgerTaskEvents：重启补的那条和台账老消息 seq 撞号——两条都留、按时刻升序；接口完整的任务不掺台账；接口没有的整段用台账', () => {
    const restartLine = progressMsg('restarted', 1, 'failed', 30_000);
    const api: Record<string, BrainTaskMessage[]> = {
      restarted: [restartLine],
      full: [msg('full', 1, 'tool_call', 'web_search {"q":"天气"}', 1_000), msg('full', 2, 'answer', '晴', 1_100)],
    };
    const ledger: Record<string, BrainTaskMessage[]> = {
      restarted: [
        msg('restarted', 1, 'thinking', '先查日历', 10_000),
        msg('restarted', 2, 'tool_call', 'calendar_query {"day":"周三"}', 20_000),
        // 收口时刻按任务最后一次落库的 updated_at 算，可能早于最后几条（心跳不更新 updated_at）——照样按时刻排
        progressMsg('restarted', 3, 'tool', 35_000, 'calendar_query 执行中'),
      ],
      // 接口完整：台账里多出来的也不掺进来（库内是全量，正文更全）
      full: [msg('full', 1, 'tool_call', 'web_search {"q":"天气"}', 1_000), msg('full', 2, 'answer', '晴', 1_100), msg('full', 3, 'control', '台账独有', 1_200)],
      legacy: [msg('legacy', 1, 'tool_call', 'calendar_query', 40_000), msg('legacy', 2, 'tool_result', '[calendar_query] 空闲', 41_000)],
    };
    const result = mergeLedgerTaskEvents(api, ledger);
    expect(result.eventsByTask.restarted!.map((item) => [item.seq, item.kind, item.ts])).toEqual([
      [1, 'thinking', 10_000],
      [2, 'tool_call', 20_000],
      [1, 'progress', 30_000],
      [3, 'progress', 35_000],
    ]);
    expect(result.eventsByTask.restarted!.filter((item) => item === restartLine)).toHaveLength(1);
    expect(result.eventsByTask.full).toBe(api.full);
    expect(result.eventsByTask.legacy).toEqual(ledger.legacy);
    expect(result.fromLedger).toEqual(['legacy', 'restarted']);
    // 入参不被改写
    expect(api.restarted).toEqual([restartLine]);
    expect(Object.keys(api)).toEqual(['restarted', 'full']);
  });

  it('mergeLedgerTaskEvents：开头被裁掉的任务——台账补上更早的；重叠部分按 seq + 类别 + 时刻 + 正文认同一条（台账正文是截断的），只留接口那份', () => {
    const fullText = '甲'.repeat(3_000);
    const api: Record<string, BrainTaskMessage[]> = { trimmed: [msg('trimmed', 3, 'tool_result', fullText, 3_000), msg('trimmed', 4, 'answer', '完成', 4_000)] };
    const ledger: Record<string, BrainTaskMessage[]> = {
      trimmed: [msg('trimmed', 1, 'tool_call', 'q1', 1_000), msg('trimmed', 2, 'tool_result', 'r1', 2_000), msg('trimmed', 3, 'tool_result', fullText.slice(0, 2_000), 3_000), msg('trimmed', 4, 'answer', '完成', 4_000)],
    };
    const merged = mergeLedgerTaskEvents(api, ledger).eventsByTask.trimmed!;
    expect(merged.map((item) => item.seq)).toEqual([1, 2, 3, 4]);
    expect(merged[2]!.content).toHaveLength(3_000);
  });

  it('mergeLedgerTaskEvents：台账里只有接口已有的那几条 → 原样用接口，不算用了台账', () => {
    // 新会话里一上来就失败的任务：最早一条就是终态进度（判成不完整、拉了台账），台账里也只有这一条
    const failedFast = progressMsg('fast', 1, 'failed', 1_000, '模型端点不可用');
    const api: Record<string, BrainTaskMessage[]> = { fast: [failedFast] };
    const result = mergeLedgerTaskEvents(api, { fast: [{ ...failedFast, content: failedFast.content.slice(0, 5) }] });
    expect(result.eventsByTask.fast).toBe(api.fast);
    expect(result.fromLedger).toEqual([]);
  });

  it('processEntries：seq 撞号的两条（重启补的那条 + 台账老消息）key 不重复', () => {
    const entries = processEntries({ events: [msg('t', 1, 'thinking', '老消息', 10_000), progressMsg('t', 1, 'failed', 30_000), msg('t', 2, 'answer', 'x', 30_000), msg('t', 2, 'answer', 'y', 30_000)], artifacts: [] });
    expect(new Set(entries.map((entry) => entry.key)).size).toBe(4);
  });
});

describe('返回标记与「未口播」（P2-5）', () => {
  const END = 300_000;
  const tasks = buildReplayTasks({
    sessionTasks: [
      // 让后台做完：会话结束后才落终态（台账里只有 running，没有终态帧）
      task('late', { createdAt: 5_000, updatedAt: 400_000, status: 'done', result: '后台做完了' }),
      // 会话期间做完、口播过；台账 updated_at 事后被刷新过（前台脱钩等）——判定以返回标记那一刻为准
      task('spoken', { createdAt: 6_000, updatedAt: 500_000, status: 'done' }),
      // 服务重启中断：从来没被口播过（不看时刻）
      task('restarted', { createdAt: 7_000, updatedAt: 200_000, status: 'failed', cancelReason: 'restart', error: '服务重启，任务中断' }),
      task('running', { createdAt: 8_000, updatedAt: 9_000, status: 'running' }),
      // 台账已清理（wire 没记录）：返回标记按任务台账合成，同样按时刻判
      task('cleaned', { createdAt: 9_000, updatedAt: 350_000, status: 'cancelled', cancelReason: 'session_end' }),
    ],
    eventsByTask: {},
    delegationEvents: [],
  });
  const wire = [update('late', 'running', 5_100), update('spoken', 'running', 6_100), update('spoken', 'done', 7_900), update('restarted', 'running', 7_100), update('running', 'running', 8_100)];

  it('chipEvents：wire 有委派记录、但终态没上过 wire（会话结束后才落终态）→ 按任务台账补一条终态；wire 有终态的不重复补', () => {
    const chips = chipEvents(tasks, wire);
    const terminals = chips.filter((chip) => ['done', 'failed', 'cancelled'].includes(chip.status)).map((chip) => [chip.delegationId, chip.status, chip.ts]);
    expect(terminals).toEqual([
      ['spoken', 'done', 7_900],
      ['restarted', 'failed', 200_000],
      ['cleaned', 'cancelled', 350_000],
      ['late', 'done', 400_000],
    ]);
    // 进行中的任务不补终态；wire 没记录的照旧合成发起那一条
    expect(chips.filter((chip) => chip.delegationId === 'running').map((chip) => chip.status)).toEqual(['running']);
    expect(chips.filter((chip) => chip.delegationId === 'cleaned').map((chip) => [chip.status, chip.ts])).toEqual([
      ['running', 9_000],
      ['cancelled', 350_000],
    ]);
  });

  it('settledAfterEndOf：会话结束后才落终态 / 重启中断的标「未口播」；会话还在进行不按时刻标；时刻取返回标记那一刻', () => {
    const chips = chipEvents(tasks, wire);
    expect(settledAfterEndOf(tasks, chips, END)).toEqual({ late: true, restarted: true, cleaned: true });
    // 会话还在进行（endAt 缺省）：只剩重启中断的
    expect(settledAfterEndOf(tasks, chips, undefined)).toEqual({ restarted: true });
    // 接进活动流：返回标记带 afterEnd（文案换「会话已结束，未口播」）
    const feed = buildActivityFeed({ transcript: [], delegationEvents: chips, settledAfterEnd: settledAfterEndOf(tasks, chips, END), messagesByDelegation: {}, interrupts: [] });
    expect(feed.filter((item) => item.kind === 'returned').map((item) => [item.delegationId, item.kind === 'returned' && item.afterEnd === true])).toEqual([
      ['spoken', false],
      ['restarted', true],
      ['cleaned', true],
      ['late', true],
    ]);
  });
});

describe('收尾状态（replayLiveness）', () => {
  const now = 10_000_000;
  const base = { startedAt: now - 3_600_000, liveHere: false, now };

  it('本窗口连着：进行中，时长走到现在', () => {
    expect(replayLiveness({ ...base, status: 'active', liveHere: true })).toEqual({ state: 'live', durationMs: 3_600_000 });
  });

  it('库里 active、本窗口没连着：最近有活动算进行中（别处连着），否则是僵尸——已中断、时长按最后一次活动', () => {
    expect(replayLiveness({ ...base, status: 'active', lastActivityAt: now - LIVE_ACTIVITY_WINDOW_MS + 1 }).state).toBe('live');
    const zombie = replayLiveness({ ...base, status: 'active', lastActivityAt: base.startedAt + 600_000 });
    expect(zombie).toEqual({ state: 'interrupted', endAt: base.startedAt + 600_000, durationMs: 600_000 });
    // 一点活动都没有：时长 0，不算到当前时刻
    expect(replayLiveness({ ...base, status: 'active' })).toEqual({ state: 'interrupted', endAt: base.startedAt, durationMs: 0 });
  });

  it('后端补收口（endReason=interrupted）：已中断，结束时刻取 endedAt', () => {
    expect(replayLiveness({ ...base, status: 'closed', endReason: 'interrupted', endedAt: base.startedAt + 120_000 })).toEqual({ state: 'interrupted', endAt: base.startedAt + 120_000, durationMs: 120_000 });
  });

  it('正常结束：已结束，取 endedAt', () => {
    expect(replayLiveness({ ...base, status: 'closed', endedAt: base.startedAt + 300_000, lastActivityAt: base.startedAt + 1 })).toEqual({ state: 'ended', endAt: base.startedAt + 300_000, durationMs: 300_000 });
  });

  it('lastActivityOf：各来源取最大', () => {
    expect(lastActivityOf([{ ts: 3 }], undefined, [{ ts: 9 }, { ts: 4 }], [])).toBe(9);
    expect(lastActivityOf([], undefined)).toBeUndefined();
  });
});

describe('本会话任务台账（sessionTasksOf）', () => {
  it('内存任务列表优先（更新鲜），库翻页补上列表里没有的老任务；两边都只认本会话', () => {
    const listed = [task('a', { status: 'running' }), task('x', { sessionId: 'sess_other' })];
    const stored = [task('a'), task('b', { status: 'failed' }), task('y', { sessionId: 'sess_other' })];
    expect(sessionTasksOf('sess_1', listed, stored).map((item) => [item.id, item.status])).toEqual([
      ['a', 'running'],
      ['b', 'failed'],
    ]);
    expect(sessionTasksOf('sess_1', [], stored).map((item) => item.id)).toEqual(['a', 'b']);
  });
});

describe('翻页取全量', () => {
  it('任务台账按会话 / 父任务翻库：一页 200 条翻到不满一页为止、游标取上一页最后一条；服务端不认过滤参数时客户端再筛', async () => {
    const rows = Array.from({ length: 250 }, (_, index) => task(`t${String(index).padStart(3, '0')}`, { createdAt: 100_000 - index }));
    api = mockApi({
      '/api/v1/tasks': (url) => {
        const beforeId = url.searchParams.get('beforeId');
        const start = beforeId === null ? 0 : rows.findIndex((row) => row.id === beforeId) + 1;
        return rows.slice(start, start + Number(url.searchParams.get('limit')));
      },
    });
    expect(await fetchAllTaskPages({ sessionId: 'sess_1' })).toHaveLength(250);
    expect(api.calls).toEqual([
      '/api/v1/tasks?sessionId=sess_1&limit=200',
      `/api/v1/tasks?sessionId=sess_1&before=${rows[199]!.createdAt}&beforeId=${rows[199]!.id}&limit=200`,
    ]);
    api.restore();
    // 老服务端不认过滤参数（回整张台账的第一页）：只留本会话 / 本父任务的
    api = mockApi({ '/api/v1/tasks': () => [task('a'), task('b', { sessionId: 'sess_other' }), task('c', { parentTaskId: 'p' })] });
    expect((await fetchAllTaskPages({ sessionId: 'sess_1' })).map((item) => item.id)).toEqual(['a', 'c']);
    expect((await fetchAllTaskPages({ parentTaskId: 'p' })).map((item) => item.id)).toEqual(['c']);
  });

  it('drainPages / fetchSessionTranscript：按 after 游标翻到底（1000 一页 → 2500 条三页 + 一次空页）', async () => {
    const rows = Array.from({ length: 2_500 }, (_, index) => tr(index + 1, index % 2 === 0 ? 'user' : 'assistant', index % 2 === 0 ? 'asr' : 'model', `第 ${index + 1} 句`));
    api = mockApi({ '/api/v1/sessions/sess_1/transcript': (url) => pageAfter(rows, url, 'sess_1') });
    const all = await fetchSessionTranscript('sess_1');
    expect(all).toHaveLength(2_500);
    expect(all[2_499]?.text).toBe('第 2500 句');
    expect(api.calls).toEqual([
      `/api/v1/sessions/sess_1/transcript?limit=${HISTORY_PAGE_LIMIT}`,
      `/api/v1/sessions/sess_1/transcript?limit=${HISTORY_PAGE_LIMIT}&after=1000`,
      `/api/v1/sessions/sess_1/transcript?limit=${HISTORY_PAGE_LIMIT}&after=2000`,
      `/api/v1/sessions/sess_1/transcript?limit=${HISTORY_PAGE_LIMIT}&after=2500`,
    ]);
  });

  it('task-events 同样翻页；接口不在（老服务端 404）时抛错由调用方回落', async () => {
    const rows = Array.from({ length: 1_200 }, (_, index) => ev(index + 1, `t${index % 3}`, Math.floor(index / 3) + 1, 'progress'));
    api = mockApi({ '/api/v1/sessions/sess_1/task-events': (url) => pageAfter(rows, url, 'sess_1') });
    expect(await fetchSessionTaskEvents('sess_1')).toHaveLength(1_200);
    await expect(fetchSessionTranscript('sess_1')).rejects.toThrow();
  });

  it('drainPages：游标不前进即停；maxPages 护栏', async () => {
    let calls = 0;
    const stuck = await drainPages(async () => {
      calls += 1;
      return { items: [1, 2], next: 7 };
    });
    expect(calls).toBe(2);
    expect(stuck).toEqual([1, 2, 1, 2]);
    calls = 0;
    let cursor = 0;
    await drainPages(async () => {
      calls += 1;
      cursor += 1;
      return { items: [cursor], next: cursor };
    }, 5);
    expect(calls).toBe(5);
  });

  it('fetchAllWireEvents：sinceOrdinal 翻页（4500 行 = 2000 + 2000 + 500），回放时间轴不再截 300 拍', async () => {
    const rows: WireEventRecord[] = Array.from({ length: 4_500 }, (_, index) => ({
      sessionId: 'interaction-1',
      generation: 1,
      ordinal: index + 1,
      direction: 'down',
      eventType: 'unit.tick',
      eventJson: JSON.stringify({ type: 'unit.tick', unitIndex: index, lane: index % 10 === 0 ? 'speak' : 'listen', ts: 1_000 * index }),
      sizeBytes: 10,
      createdAt: 1_000 * index,
    }));
    api = mockApi({ '/api/v1/wire/events': (url) => pageSinceOrdinal(rows, url) });
    const all = await fetchAllWireEvents('interaction-1', 'unit.tick');
    expect(all).toHaveLength(4_500);
    expect(api.calls).toHaveLength(3);
    expect(api.calls[1]).toContain('sinceOrdinal=2000');
    expect(api.calls[0]).toContain(`limit=${WIRE_PAGE_LIMIT}`);
    // 回放取全量；对话页回灌仍只留尾部 300
    expect(rebuildUnits(all, Number.POSITIVE_INFINITY)).toHaveLength(4_500);
    expect(rebuildUnits(all)).toHaveLength(300);
  });

  it('rebuildTranscript：回放传 Infinity 不截 100 条', () => {
    const deltas: WireEventRecord[] = Array.from({ length: 150 }, (_, index) => ({
      sessionId: 'interaction-1',
      generation: 1,
      ordinal: index + 1,
      direction: 'down',
      eventType: 'transcript.delta',
      eventJson: JSON.stringify({ type: 'transcript.delta', role: index % 2 === 0 ? 'user' : 'assistant', text: `句${index}` }),
      sizeBytes: 1,
      createdAt: 10_000 * index,
    }));
    expect(rebuildTranscript(deltas, [], Number.POSITIVE_INFINITY)).toHaveLength(150);
    expect(rebuildTranscript(deltas)).toHaveLength(100);
  });

  it('fetchAllDelegationMessages：库回落单次最多 1000 条，按最后一条 seq 继续翻', async () => {
    const all = Array.from({ length: 2_300 }, (_, index) => ({ seq: index + 1, taskId: 't1', role: 'assistant', kind: 'progress', content: `m${index + 1}`, iteration: 1, ts: index }));
    api = mockApi({
      '/api/v1/delegations/t1/messages': (url) => {
        const after = Number(url.searchParams.get('after') ?? '0');
        const messages = all.filter((item) => item.seq > after).slice(0, 1_000);
        return { delegationId: 't1', after, next: messages.length > 0 ? messages[messages.length - 1]!.seq : after, messages };
      },
    });
    const result = await fetchAllDelegationMessages('t1');
    expect(result.messages).toHaveLength(2_300);
    expect(result.next).toBe(2_300);
    expect(api.calls).toEqual(['/api/v1/delegations/t1/messages', '/api/v1/delegations/t1/messages?after=1000', '/api/v1/delegations/t1/messages?after=2000', '/api/v1/delegations/t1/messages?after=2300']);
  });
});

describe('时间轴同色合并', () => {
  it('timelineRuns：相邻同色并成一段', () => {
    const lanes = ['listen', 'listen', 'speak', 'speak', 'speak', 'think', 'listen'];
    const units = lanes.map((lane, index) => ({ type: 'unit.tick' as const, unitIndex: index, lane: lane as 'listen', ts: index }));
    expect(timelineRuns(units, (unit) => unit.lane).map((run) => [run.color, run.start, run.length])).toEqual([
      ['listen', 0, 2],
      ['speak', 2, 3],
      ['think', 5, 1],
      ['listen', 6, 1],
    ]);
  });
});
