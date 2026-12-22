/**
 * 会话结束后的委派状态对齐（store/delegationSync.ts）：交互 WS 关了以后，推送（管理 WS delegation.event）
 * 与对账（REST 任务表）走同一套规则补齐委派。
 * - 「让后台做完」后任务跑完 / 失败 / 被停：最新态就地换成与实时帧同形的终态帧，全历史补一条，记进 settled；
 * - 只前进不倒退：queued → running → cancelling → 终态；旧缓存 / 迟到帧不把终态拉回进行中，也不把 running 拉回 queued；
 * - 停止中（cancelling）与停止原因 / 前台脱钩：进行中的前进只换状态与停止字段；终态帧缺停止字段时保留旧值；同态补停止字段；
 * - 任务表里没有的委派原样保留；无变化返回 undefined（store 不 set）；
 * - 刷新回灌：最新态已是终态、台账里却没有终态帧 → 按任务表补进全历史，最新态不动；
 * - 任务状态词表（与打断线 store/taskStop 共用）：waiting_tool（工具轮执行中）算进行中，cancelling 是正在停止，destroyed 记已停止。
 */
import { describe, expect, it } from 'vitest';
import type { DelegationUpdateMessage } from '@cpmo/protocol';
import {
  DELEGATION_SUMMARY_MAX,
  isTerminalDelegationStatus,
  reconcileDelegationsWithTasks,
  settleDelegations,
  taskStatusUpdateOf,
  type DelegationView,
} from '../src/store/delegationSync';
import { delegationStatusOf } from '../src/store/hydrate';
import type { TaskSummary } from '../src/types/api';

const STARTED_AT = 1_700_000_000_000;

const update = (
  delegationId: string,
  status: DelegationUpdateMessage['status'],
  summary = `任务 ${delegationId}`,
  ts = STARTED_AT,
): DelegationUpdateMessage => ({ type: 'delegation.update', delegationId, status, summary, ts });

const task = (id: string, status: TaskSummary['status'], extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  request: `任务 ${id}`,
  mode: 'default',
  status,
  rounds: 2,
  createdAt: STARTED_AT,
  updatedAt: STARTED_AT + 90_000,
  sessionId: 'core-1',
  pendingSends: 0,
  openPipes: 0,
  ...extra,
});

/** 实时会话里委派跑起来时的样子：最新态 running、全历史只有一条 running。 */
const liveRunning = (...ids: string[]): DelegationView => ({
  delegations: ids.map((id) => update(id, 'running')),
  delegationEvents: ids.map((id) => update(id, 'running')),
});

describe('reconcileDelegationsWithTasks：会话结束后按任务表补齐', () => {
  it('running → done：就地换成终态帧（摘要=结论、ts=落终态时刻），全历史补一条，记进 settled', () => {
    const view: DelegationView = {
      delegations: [update('d1', 'running', '查北京天气'), update('d0', 'done', '订好了')],
      delegationEvents: [update('d0', 'running'), update('d0', 'done', '订好了'), update('d1', 'running', '查北京天气')],
    };
    const synced = reconcileDelegationsWithTasks(view, [
      task('d1', 'done', { result: '北京明天晴，最高 25 度。', updatedAt: STARTED_AT + 42_000 }),
      task('d0', 'done', { result: '订好了' }),
    ]);

    const settled = { type: 'delegation.update', delegationId: 'd1', status: 'done', summary: '北京明天晴，最高 25 度。', ts: STARTED_AT + 42_000 };
    expect(synced?.delegations).toEqual([settled, view.delegations[1]]);
    // 没变的那条还是原对象（右栏卡片不重挂）
    expect(synced?.delegations[1]).toBe(view.delegations[1]);
    expect(synced?.delegationEvents).toEqual([...view.delegationEvents, settled]);
    expect(synced?.settled).toEqual(['d1']);
  });

  it('failed / cancelled：摘要取失败 / 停止原因；结论 / 原因为空时沿用原摘要（不留空标题）', () => {
    const synced = reconcileDelegationsWithTasks(liveRunning('a', 'b', 'c'), [
      task('a', 'failed', { error: '模型请求超时' }),
      task('b', 'cancelled', { error: '后台任务已取消。' }),
      task('c', 'done', { result: '' }),
    ]);
    expect(synced?.delegations.map((item) => [item.status, item.summary])).toEqual([
      ['failed', '模型请求超时'],
      ['cancelled', '后台任务已取消。'],
      ['done', '任务 c'],
    ]);
    expect(synced?.settled).toEqual(['a', 'b', 'c']);
  });

  it('摘要按实时帧口径截到 120 字（全文由「查看结论」另取）', () => {
    const long = '结'.repeat(500);
    const synced = reconcileDelegationsWithTasks(liveRunning('d1'), [task('d1', 'done', { result: long })]);
    expect(synced?.delegations[0]?.summary).toBe(long.slice(0, DELEGATION_SUMMARY_MAX));
    expect(DELEGATION_SUMMARY_MAX).toBe(120);
  });

  it('还在跑（running / waiting_tool / paused）：什么都不变，返回 undefined', () => {
    for (const status of ['running', 'waiting_tool', 'paused'] as const) {
      expect(reconcileDelegationsWithTasks(liveRunning('d1'), [task('d1', status)]), status).toBeUndefined();
    }
  });

  it('只前进不倒退：任务表旧缓存不把终态拉回进行中，也不把 running 拉回 queued', () => {
    const done: DelegationView = { delegations: [update('d1', 'done', '结论')], delegationEvents: [update('d1', 'done', '结论')] };
    expect(reconcileDelegationsWithTasks(done, [task('d1', 'running')])).toBeUndefined();
    expect(reconcileDelegationsWithTasks(liveRunning('d1'), [task('d1', 'pending')])).toBeUndefined();
  });

  it('终态之间互不覆盖：实时帧给过 cancelled，任务表说 failed 也不改', () => {
    const cancelled: DelegationView = {
      delegations: [update('d1', 'cancelled', '后台任务已取消。')],
      delegationEvents: [update('d1', 'running'), update('d1', 'cancelled', '后台任务已取消。')],
    };
    expect(reconcileDelegationsWithTasks(cancelled, [task('d1', 'failed', { error: 'x' })])).toBeUndefined();
  });

  it('queued → running：只换状态，摘要与起点 ts 不动（任务卡计时不跳），不补全历史', () => {
    const view: DelegationView = { delegations: [update('d1', 'queued', '订闹钟', STARTED_AT + 5)], delegationEvents: [] };
    const synced = reconcileDelegationsWithTasks(view, [task('d1', 'running')]);
    expect(synced?.delegations).toEqual([update('d1', 'running', '订闹钟', STARTED_AT + 5)]);
    expect(synced?.delegationEvents).toBe(view.delegationEvents);
    expect(synced?.settled).toEqual([]);
  });

  it('任务表里找不到的委派原样保留（不猜状态）', () => {
    const view = liveRunning('d1', 'd2');
    expect(reconcileDelegationsWithTasks(view, [task('other', 'done')])).toBeUndefined();
    const synced = reconcileDelegationsWithTasks(view, [task('d2', 'done', { result: 'ok' })]);
    expect(synced?.delegations[0]).toBe(view.delegations[0]);
    expect(synced?.delegations[1]).toMatchObject({ delegationId: 'd2', status: 'done', summary: 'ok' });
  });

  it('幂等：对齐过一次再用同一份任务表对齐，什么都不变', () => {
    const tasks = [task('d1', 'done', { result: '好了' })];
    const first = reconcileDelegationsWithTasks(liveRunning('d1'), tasks);
    expect(first).toBeDefined();
    expect(reconcileDelegationsWithTasks(first!, tasks)).toBeUndefined();
  });

  it('刷新回灌：最新态已是终态（来自任务表）、台账里没有终态帧 → 按任务表补进全历史，最新态不动', () => {
    const view: DelegationView = {
      // rebuildDelegations 的样子：摘要是原话
      delegations: [update('d1', 'done', '任务 d1'), update('d2', 'cancelled', '任务 d2')],
      // 台账只记到会话结束：d1 只有 running；d2 会话期间就收到了终态帧
      delegationEvents: [update('d1', 'running'), update('d2', 'running'), update('d2', 'cancelled', '后台任务已取消。')],
    };
    const synced = reconcileDelegationsWithTasks(view, [
      task('d1', 'done', { result: '查到了', updatedAt: STARTED_AT + 7_000 }),
      task('d2', 'cancelled', { error: '后台任务已取消。' }),
    ]);
    expect(synced?.delegations).toBe(view.delegations);
    expect(synced?.delegationEvents).toEqual([
      ...view.delegationEvents,
      { type: 'delegation.update', delegationId: 'd1', status: 'done', summary: '查到了', ts: STARTED_AT + 7_000 },
    ]);
    expect(synced?.settled).toEqual(['d1']);
  });

  it('刷新回灌：任务表状态和最新态对不上就不补（返回标记不能和任务卡打架）', () => {
    const view: DelegationView = { delegations: [update('d1', 'done')], delegationEvents: [update('d1', 'running')] };
    expect(reconcileDelegationsWithTasks(view, [task('d1', 'failed', { error: 'x' })])).toBeUndefined();
  });
});

describe('settleDelegations：推送帧（delegation.event）与任务表同一套规则', () => {
  it('cancelling（带停止原因 / 前台脱钩）只换状态与停止字段：摘要仍是原话、ts 仍是起点，不补全历史、不算落定', () => {
    const view = liveRunning('d1');
    const synced = settleDelegations(view, [{ delegationId: 'd1', status: 'cancelling', cancelReason: 'user_stop', frontDetached: true, ts: STARTED_AT + 3_000 }]);
    expect(synced?.delegations).toEqual([{ ...update('d1', 'running'), status: 'cancelling', cancelReason: 'user_stop', frontDetached: true }]);
    expect(synced?.delegationEvents).toBe(view.delegationEvents);
    expect(synced?.settled).toEqual([]);
  });

  it('cancelling → cancelled：终态帧缺停止字段时保留旧值（停止原因 / 前台脱钩照常显示），全历史补一条、记进 settled', () => {
    const stopping: DelegationView = {
      delegations: [{ ...update('d1', 'running'), status: 'cancelling', cancelReason: 'session_end', frontDetached: true }],
      delegationEvents: [update('d1', 'running')],
    };
    const synced = settleDelegations(stopping, [{ delegationId: 'd1', status: 'cancelled', summary: '会话结束，任务已停止', ts: STARTED_AT + 8_000 }]);
    const settled = {
      type: 'delegation.update',
      delegationId: 'd1',
      status: 'cancelled',
      summary: '会话结束，任务已停止',
      ts: STARTED_AT + 8_000,
      cancelReason: 'session_end',
      frontDetached: true,
    };
    expect(synced?.delegations).toEqual([settled]);
    expect(synced?.delegationEvents).toEqual([...stopping.delegationEvents, settled]);
    expect(synced?.settled).toEqual(['d1']);
    // 同一终态再推一次（重复帧 / 重连对账）：幂等
    expect(settleDelegations(synced!, [{ delegationId: 'd1', status: 'cancelled', summary: '会话结束，任务已停止', ts: STARTED_AT + 8_000 }])).toBeUndefined();
  });

  it('同态只补停止字段：推送先给了 cancelling，对账再带来 cancelReason；已落定的终态也能补上前台脱钩（不再追加全历史）', () => {
    const stopping: DelegationView = { delegations: [{ ...update('d1', 'running'), status: 'cancelling' }], delegationEvents: [update('d1', 'running')] };
    const patched = settleDelegations(stopping, [{ delegationId: 'd1', status: 'cancelling', cancelReason: 'voice' }]);
    expect(patched?.delegations[0]).toMatchObject({ status: 'cancelling', cancelReason: 'voice' });
    expect(patched?.settled).toEqual([]);

    const done: DelegationView = { delegations: [update('d2', 'done', '结论')], delegationEvents: [update('d2', 'done', '结论')] };
    const detached = settleDelegations(done, [{ delegationId: 'd2', status: 'done', frontDetached: true }]);
    expect(detached?.delegations[0]).toMatchObject({ status: 'done', summary: '结论', frontDetached: true });
    expect(detached?.delegationEvents).toBe(done.delegationEvents);
    expect(detached?.settled).toEqual([]);
  });

  it('迟到的低序帧（running 在 cancelling / 终态之后才到）一律忽略', () => {
    const stopping: DelegationView = { delegations: [{ ...update('d1', 'running'), status: 'cancelling', cancelReason: 'user_stop' }], delegationEvents: [] };
    expect(settleDelegations(stopping, [{ delegationId: 'd1', status: 'running' }])).toBeUndefined();
    expect(settleDelegations(stopping, [{ delegationId: 'd1', status: 'waiting_tool' }])).toBeUndefined();
  });

  it('任务表行带停止原因：会话结束随会话停止的委派落 cancelled(session_end)，与推送同形', () => {
    const fromTable = taskStatusUpdateOf(task('d1', 'cancelled', { cancelReason: 'session_end', error: '会话结束，任务已停止', updatedAt: STARTED_AT + 6_000 }));
    expect(fromTable).toEqual({ delegationId: 'd1', status: 'cancelled', cancelReason: 'session_end', summary: '会话结束，任务已停止', ts: STARTED_AT + 6_000 });
    const synced = reconcileDelegationsWithTasks(liveRunning('d1'), [task('d1', 'cancelled', { cancelReason: 'session_end', error: '会话结束，任务已停止', updatedAt: STARTED_AT + 6_000 })]);
    expect(synced?.delegations[0]).toEqual({
      type: 'delegation.update',
      delegationId: 'd1',
      status: 'cancelled',
      summary: '会话结束，任务已停止',
      ts: STARTED_AT + 6_000,
      cancelReason: 'session_end',
    });
    expect(synced?.settled).toEqual(['d1']);
  });

  it('未知状态（新服务端多了枚举值）：不猜，原样保留', () => {
    expect(settleDelegations(liveRunning('d1'), [{ delegationId: 'd1', status: 'exploded' as never }])).toBeUndefined();
  });
});

describe('任务状态词表', () => {
  it('waiting_tool（工具轮执行中）/ paused 算进行中；cancelling 是正在停止；destroyed 记已停止；缺省 / 未知归失败', () => {
    expect(delegationStatusOf('waiting_tool')).toBe('running');
    expect(delegationStatusOf('paused')).toBe('running');
    expect(delegationStatusOf('pending')).toBe('queued');
    expect(delegationStatusOf('cancelling')).toBe('cancelling');
    expect(delegationStatusOf('destroyed')).toBe('cancelled');
    expect(delegationStatusOf(undefined)).toBe('failed');
    expect(delegationStatusOf('weird')).toBe('failed');
  });

  it('终态 = done / failed / cancelled（cancelling 还在路上）', () => {
    expect((['queued', 'running', 'cancelling', 'done', 'failed', 'cancelled'] as const).filter(isTerminalDelegationStatus)).toEqual([
      'done',
      'failed',
      'cancelled',
    ]);
  });
});
