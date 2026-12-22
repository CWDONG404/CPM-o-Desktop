/**
 * 打断中止线·停止纯函数层（store/taskStop.ts）：brain→交互状态映射、delegation.update 合并保留停止字段、
 * 状态事件只改已有项且不回退、乐观「正在停止…」不覆盖已到达的真实状态、cancelling 超 10 秒判定、
 * 停止接口 404 = 任务已结束、停止副文案片段。
 */
import { describe, expect, it } from 'vitest';
import type { DelegationTaskStatusView, DelegationUpdateMessage } from '@cpmo/protocol';
import { ApiError } from '../src/api/http';
import {
  CANCELLING_SLOW_MS,
  applyTaskStatus,
  cancellingSince,
  isCancellingSlow,
  isTaskNotRunningError,
  markDelegationCancelling,
  markTaskCancelling,
  mergeDelegationUpdate,
  parseDelegationEventFrame,
  reconcileDelegations,
  stopNoteParts,
  taskStatusOf,
  toDelegationStatus,
} from '../src/store/taskStop';

const update = (patch: Partial<DelegationUpdateMessage> = {}): DelegationUpdateMessage => ({
  type: 'delegation.update',
  delegationId: 'd1',
  status: 'running',
  summary: '查天气',
  ts: 1_000,
  ...patch,
});

describe('toDelegationStatus：brain 台账状态 → 交互端委派状态', () => {
  it('按约定映射九态', () => {
    const cases: Array<[DelegationTaskStatusView, string]> = [
      ['pending', 'queued'],
      ['running', 'running'],
      ['waiting_tool', 'running'],
      ['paused', 'running'],
      ['cancelling', 'cancelling'],
      ['done', 'done'],
      ['failed', 'failed'],
      ['cancelled', 'cancelled'],
      ['destroyed', 'cancelled'],
    ];
    for (const [brain, expected] of cases) expect(toDelegationStatus(brain), brain).toBe(expected);
  });
});

describe('mergeDelegationUpdate：新帧整体替换，但缺停止字段时保留旧值', () => {
  it('最终 cancelled 帧不带 cancelReason → 保留 cancelling 帧的原因与 frontDetached', () => {
    const prev = update({ status: 'cancelling', cancelReason: 'voice', frontDetached: true, summary: '正在停止' });
    const merged = mergeDelegationUpdate(prev, update({ status: 'cancelled', summary: '已停止', ts: 2_000 }));
    expect(merged).toMatchObject({ status: 'cancelled', summary: '已停止', ts: 2_000, cancelReason: 'voice', frontDetached: true });
  });

  it('新帧自带的字段优先；首帧原样返回', () => {
    const prev = update({ status: 'cancelling', cancelReason: 'voice', frontDetached: true });
    const merged = mergeDelegationUpdate(prev, update({ status: 'cancelled', cancelReason: 'session_end', frontDetached: false }));
    expect(merged.cancelReason).toBe('session_end');
    expect(merged.frontDetached).toBe(false);
    const first = update();
    expect(mergeDelegationUpdate(undefined, first)).toBe(first);
    expect('cancelReason' in mergeDelegationUpdate(update(), update({ status: 'done' }))).toBe(false);
  });
});

describe('applyTaskStatus：状态事件只改已有同 id 项', () => {
  const list = [update({ delegationId: 'a' }), update({ delegationId: 'b', status: 'queued' })];

  it('映射状态并合并停止字段，不动摘要与时间戳，不新增条目', () => {
    const next = applyTaskStatus(list, { delegationId: 'a', status: 'cancelled', cancelReason: 'session_end', frontDetached: true });
    expect(next).toHaveLength(2);
    expect(next[0]).toMatchObject({ delegationId: 'a', status: 'cancelled', cancelReason: 'session_end', frontDetached: true, summary: '查天气', ts: 1_000 });
    expect(next[1]).toBe(list[1]);
  });

  it('未知 id / 无变化 → 原引用返回', () => {
    expect(applyTaskStatus(list, { delegationId: 'zzz', status: 'done' })).toBe(list);
    expect(applyTaskStatus(list, { delegationId: 'a', status: 'waiting_tool' })).toBe(list);
  });

  it('迟到的低序状态忽略（终态不回退成处理中，cancelling 不回退成 running）', () => {
    const done = applyTaskStatus(list, { delegationId: 'a', status: 'done' });
    expect(applyTaskStatus(done, { delegationId: 'a', status: 'running' })).toBe(done);
    const stopping = applyTaskStatus(list, { delegationId: 'a', status: 'cancelling', cancelReason: 'user_stop' });
    expect(applyTaskStatus(stopping, { delegationId: 'a', status: 'paused' })).toBe(stopping);
    // 事件缺 cancelReason 时保留已有原因
    expect(applyTaskStatus(stopping, { delegationId: 'a', status: 'cancelled' })[0]).toMatchObject({ status: 'cancelled', cancelReason: 'user_stop' });
  });
});

describe('乐观「正在停止…」', () => {
  it('仅 queued/running 置 cancelling + user_stop；已是 cancelling/终态原样不动', () => {
    const list = [update({ delegationId: 'a' }), update({ delegationId: 'b', status: 'cancelled' }), update({ delegationId: 'c', status: 'cancelling', cancelReason: 'voice' })];
    const next = markDelegationCancelling(list, 'a');
    expect(next[0]).toMatchObject({ status: 'cancelling', cancelReason: 'user_stop' });
    expect(markDelegationCancelling(list, 'b')).toBe(list);
    expect(markDelegationCancelling(list, 'c')).toBe(list);
    expect(markDelegationCancelling(list, 'nope')).toBe(list);
  });

  it('任务台账行同理（刷新 updatedAt 作为计时兜底起点）', () => {
    const running = { status: 'waiting_tool' as const, updatedAt: 5 };
    expect(markTaskCancelling(running, 99)).toEqual({ status: 'cancelling', cancelReason: 'user_stop', updatedAt: 99 });
    const done = { status: 'done' as const, updatedAt: 5 };
    expect(markTaskCancelling(done, 99)).toBe(done);
  });
});

describe('cancelling 超 10 秒提示', () => {
  it('阈值严格大于才提示；未进入 cancelling（since 缺省）不提示', () => {
    expect(CANCELLING_SLOW_MS).toBe(10_000);
    expect(isCancellingSlow(undefined, 1_000_000)).toBe(false);
    expect(isCancellingSlow(0, 9_999)).toBe(false);
    expect(isCancellingSlow(0, 10_000)).toBe(false);
    expect(isCancellingSlow(0, 10_001)).toBe(true);
    expect(isCancellingSlow(0, 3_001, 3_000)).toBe(true);
  });

  it('起点取客户端首次观察与 updatedAt 中较早者，缺一取另一', () => {
    expect(cancellingSince(5_000, 2_000)).toBe(2_000);
    expect(cancellingSince(5_000, 8_000)).toBe(5_000);
    expect(cancellingSince(undefined, 8_000)).toBe(8_000);
    expect(cancellingSince(5_000)).toBe(5_000);
    expect(cancellingSince(undefined)).toBeUndefined();
  });
});

describe('isTaskNotRunningError：停止接口 404 = 任务已结束', () => {
  it('HTTP 404（ApiError.status）或文案含 not running 判为已结束；其它错误不是', () => {
    expect(isTaskNotRunningError(new ApiError('delegation not running: d1', 404, '/delegations/d1/stop'))).toBe(true);
    expect(isTaskNotRunningError(new ApiError('whatever', 404, '/x'))).toBe(true);
    expect(isTaskNotRunningError(new Error('delegation not running: d1'))).toBe(true);
    expect(isTaskNotRunningError(new ApiError('brain unavailable', 503, '/delegations/d1/stop'))).toBe(false);
    expect(isTaskNotRunningError(new Error('network down'))).toBe(false);
    expect(isTaskNotRunningError('not running')).toBe(false);
    expect(isTaskNotRunningError(undefined)).toBe(false);
  });
});

describe('stopNoteParts：停止副文案', () => {
  const words = {
    cancellingSlow: '后台进程可能仍在退出',
    frontDetached: '前台已不再等待此结果',
    reasons: { user_stop: '用户停止', voice: '口头取消', session_end: '会话结束', model_abort: '前台已放弃', timeout: '超时', restart: '重启中断' },
  };
  it('顺序：原因 → 前台已不再等待 → 停得太久；全无则空', () => {
    expect(stopNoteParts(words, { cancelReason: 'model_abort', frontDetached: true, slow: true })).toEqual(['前台已放弃', '前台已不再等待此结果', '后台进程可能仍在退出']);
    expect(stopNoteParts(words, { frontDetached: false, slow: false })).toEqual([]);
    expect(stopNoteParts(words, { cancelReason: 'restart' })).toEqual(['重启中断']);
  });
});

describe('reconcileDelegations：会话结束对账', () => {
  it('只回写仍活跃（queued/running/cancelling）的项；台账里没有的项与已终态的项原样保留', () => {
    const list = [
      update({ delegationId: 'run' }),
      update({ delegationId: 'stop', status: 'cancelling', cancelReason: 'user_stop' }),
      update({ delegationId: 'gone' }),
      update({ delegationId: 'fin', status: 'done' }),
    ];
    const next = reconcileDelegations(list, [
      { id: 'run', status: 'done' },
      { id: 'stop', status: 'cancelled' },
      { id: 'fin', status: 'failed', cancelReason: 'timeout' },
    ]);
    expect(next.map((item) => item.status)).toEqual(['done', 'cancelled', 'running', 'done']);
    expect(next[1]?.cancelReason).toBe('user_stop');
    expect(next[2]).toBe(list[2]);
    expect(next[3]).toBe(list[3]);
    expect(reconcileDelegations(list, [])).toBe(list);
  });

  it('taskStatusOf 只带出存在的停止字段', () => {
    expect(taskStatusOf({ id: 'x', status: 'running' })).toEqual({ delegationId: 'x', status: 'running' });
    expect(taskStatusOf({ id: 'x', status: 'cancelled', cancelReason: 'session_end', frontDetached: true })).toEqual({
      delegationId: 'x',
      status: 'cancelled',
      cancelReason: 'session_end',
      frontDetached: true,
    });
  });
});

describe('parseDelegationEventFrame：管理 WS delegation.event 帧', () => {
  it('解出状态事件（字符串 / 已解析对象两种入参），只带出存在的停止字段与终态说明', () => {
    const frame = { type: 'delegation.event', data: { delegationId: 'd9', status: 'cancelled', sessionId: 's1', cancelReason: 'session_end', summary: '已停止', ts: 42 } };
    // summary（终态结论 / 原因）随帧带出：会话结束后据此补终态帧与「后台已返回」标记
    expect(parseDelegationEventFrame(JSON.stringify(frame))).toEqual({ delegationId: 'd9', status: 'cancelled', cancelReason: 'session_end', summary: '已停止', ts: 42 });
    expect(parseDelegationEventFrame({ type: 'delegation.event', data: { delegationId: 'd9', status: 'waiting_tool', frontDetached: true, ts: 1 } })).toEqual({
      delegationId: 'd9',
      status: 'waiting_tool',
      frontDetached: true,
      ts: 1,
    });
  });

  it('别的帧型 / 非 JSON / 残帧 / 未知状态一律忽略', () => {
    expect(parseDelegationEventFrame(JSON.stringify({ type: 'prompt.event', data: { delegationId: 'd9', status: 'done' } }))).toBeUndefined();
    expect(parseDelegationEventFrame('not json')).toBeUndefined();
    expect(parseDelegationEventFrame(JSON.stringify({ type: 'delegation.event' }))).toBeUndefined();
    expect(parseDelegationEventFrame({ type: 'delegation.event', data: { status: 'done' } })).toBeUndefined();
    expect(parseDelegationEventFrame({ type: 'delegation.event', data: { delegationId: 'd9', status: 'exploded' } })).toBeUndefined();
  });

  it('事件经 applyTaskStatus 回写：映射状态、只改已有项', () => {
    const event = parseDelegationEventFrame({ type: 'delegation.event', data: { delegationId: 'd1', status: 'destroyed', ts: 3 } });
    expect(event).toBeDefined();
    const list = [update()];
    expect(applyTaskStatus(list, event!)[0]?.status).toBe('cancelled');
    expect(applyTaskStatus([update({ delegationId: 'other' })], event!)).toHaveLength(1);
  });
});
