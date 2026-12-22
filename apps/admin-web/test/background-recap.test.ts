/**
 * 后台任务的下次会话提醒口径（store/backgroundRecap.ts）：
 * - 已结束语音会话的任务、在最近一次会话结束之后才 done / failed 才提醒；会话里做完的、取消 / 销毁 / 还在跑的、
 *   不属于语音会话的、子任务（run_subtask 派出，沿用父任务会话号）都不提醒；
 * - 定时任务到点发起的（origin.kind=cron，不挂会话）：不看会话号，水位之后做完即提醒（没有已结束会话时水位 = ackedThrough）；
 *   子任务 / 取消 / 销毁同样不算；会话进行中做完的实时出现、会话一结束就不再出现；
 * - 每个任务只在完成后的第一个会话里提醒（那个会话一结束就不再出现），上一会话留下的任务在本会话进行中做完也算本会话的；
 * - 确认水位（点过「去看看」或 ×）之后才完成的才提醒，水位只进不退；
 * - 摘要截断与「等 N 个」、「去看看」去向；组头「会话结束后又做完 N 个」。
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { SessionListItem } from '@cpmo/protocol';
import { RECAP_ITEM_MAX_CHARS, computeBackgroundRecap, recapItems, recapTarget, useBackgroundRecapAck } from '../src/store/backgroundRecap';
import { groupTasks } from '../src/store/taskGroups';
import type { TaskSummary } from '../src/types/api';
import { useLocaleStore } from '../src/i18n/locale';

// 确认水位经 zustand persist 写 window.localStorage：node 环境没有 window，导入 store 之前摆一个只带内存版 localStorage 的
const storage = vi.hoisted(() => {
  const data = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  g.window ??= {};
  (g.window as Record<string, unknown>).localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  return data;
});

// 组头 meta 的日期词按界面语言出；node 环境 navigator 是 en，断言中文前先钉住语言
beforeAll(() => useLocaleStore.getState().setPreference('zh-CN'));

const T0 = 1_700_000_000_000;
const S = 1_000;

/** endedAt 缺省 = 还在跑（/sessions 对 active 会话不下发 endedAt）。 */
const session = (sessionId: string, startedAt: number, endedAt?: number): SessionListItem => ({
  sessionId,
  inputMode: 'duplex',
  modelState: 'listen',
  toolCallCount: 0,
  firstReplyMs: 0,
  startedAt,
  ...(endedAt !== undefined ? { endedAt } : {}),
  durationMs: (endedAt ?? startedAt) - startedAt,
  unitCount: 0,
  utteranceCount: 0,
  forkPath: 'root',
  status: endedAt !== undefined ? 'closed' : 'active',
  pinned: false,
  title: '',
  titleSource: '',
  groupId: 'default',
  archived: false,
});

const task = (id: string, sessionId: string | undefined, status: TaskSummary['status'], updatedAt: number, request = id): TaskSummary => ({
  id,
  request,
  mode: 'default',
  status,
  rounds: 2,
  createdAt: T0,
  updatedAt,
  pendingSends: 0,
  openPipes: 0,
  ...(sessionId !== undefined ? { sessionId } : {}),
});

const ids = (list: readonly TaskSummary[] | undefined): string[] => (list ?? []).map((item) => item.id);

/** 定时任务到点发起的：不挂会话，来源 origin={kind:'cron', jobId}。 */
const cronTask = (id: string, status: TaskSummary['status'], updatedAt: number, jobId = 'cron_ab12cd34'): TaskSummary => ({
  ...task(id, undefined, status, updatedAt),
  origin: { kind: 'cron', jobId },
});

describe('computeBackgroundRecap', () => {
  it('会话结束后才做完的提醒；会话里就做完（当场口播过）的不提醒', () => {
    const recap = computeBackgroundRecap({
      sessions: [session('s1', T0, T0 + 60 * S)],
      tasks: [task('during', 's1', 'done', T0 + 30 * S), task('after', 's1', 'done', T0 + 120 * S)],
    });
    expect(ids(recap?.done)).toEqual(['after']);
    expect(recap?.failed).toEqual([]);
    expect(recap?.latestAt).toBe(T0 + 120 * S);
  });

  it('取消 / 销毁 / 还在跑的不算；没做成的单独计；同类按完成先后', () => {
    const recap = computeBackgroundRecap({
      sessions: [session('s1', T0, T0 + 60 * S)],
      tasks: [
        task('cancelled', 's1', 'cancelled', T0 + 90 * S),
        task('destroyed', 's1', 'destroyed', T0 + 90 * S),
        task('running', 's1', 'running', T0 + 90 * S),
        task('waiting', 's1', 'waiting_tool', T0 + 90 * S),
        task('late', 's1', 'done', T0 + 300 * S),
        task('failed', 's1', 'failed', T0 + 100 * S),
        task('early', 's1', 'done', T0 + 110 * S),
      ],
    });
    expect(ids(recap?.done)).toEqual(['early', 'late']);
    expect(ids(recap?.failed)).toEqual(['failed']);
    expect(recap?.latestAt).toBe(T0 + 300 * S);
  });

  it('不属于语音会话的不算：其他自动化触发（无 sessionId、也不是定时任务发起的）、对外接口会话（bsess_* 不在会话列表）', () => {
    expect(
      computeBackgroundRecap({
        sessions: [session('s1', T0, T0 + 60 * S)],
        tasks: [task('auto', undefined, 'done', T0 + 120 * S), task('api', 'bsess_1234', 'done', T0 + 120 * S)],
      }),
    ).toBeNull();
  });

  it('子任务不算（沿用父任务会话号，是父任务内部的事）：只提醒父任务', () => {
    const recap = computeBackgroundRecap({
      sessions: [session('s1', T0, T0 + 60 * S)],
      tasks: [{ ...task('child', 's1', 'done', T0 + 100 * S), parentTaskId: 'parent', mode: 'subtask' }, task('parent', 's1', 'done', T0 + 120 * S)],
    });
    expect(ids(recap?.done)).toEqual(['parent']);
  });

  it('没有结束过的会话：什么都不提醒', () => {
    expect(computeBackgroundRecap({ sessions: [], tasks: [task('x', 's1', 'done', T0)] })).toBeNull();
    expect(computeBackgroundRecap({ sessions: [session('s1', T0)], tasks: [task('x', 's1', 'done', T0 + S)] })).toBeNull();
  });

  it('每个任务只在完成后的第一个会话里提醒：下一个会话进行中照常提醒，它一结束就不再出现', () => {
    const tasks = [task('j', 's1', 'done', T0 + 150 * S)];
    const s1 = session('s1', T0, T0 + 60 * S);
    // 开始页（没有会话在跑）与下一个会话 s2 进行中（s2 还没有 endedAt）：都提醒
    expect(ids(computeBackgroundRecap({ sessions: [s1], tasks })?.done)).toEqual(['j']);
    expect(ids(computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S), s1], tasks })?.done)).toEqual(['j']);
    // s2 结束：水位越过 j，开始页与再下一个会话都不再提醒
    expect(computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S, T0 + 300 * S), s1], tasks })).toBeNull();
    expect(computeBackgroundRecap({ sessions: [session('s3', T0 + 400 * S), session('s2', T0 + 200 * S, T0 + 300 * S), s1], tasks })).toBeNull();
  });

  it('上一会话留下的任务在本会话进行中才做完：实时出现在本会话顶部，本会话结束后不再出现', () => {
    const s1 = session('s1', T0, T0 + 60 * S);
    const tasks = [task('k', 's1', 'done', T0 + 250 * S), task('own', 's2', 'done', T0 + 260 * S)];
    const live = computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S), s1], tasks });
    expect(ids(live?.done)).toEqual(['k']); // 本会话自己的任务不算（它当场回填口播）
    expect(computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S, T0 + 300 * S), s1], tasks })).toBeNull();
  });

  it('只看最近一次会话结束的水位：更早会话留下、在后面会话都结束后才做完的也提醒', () => {
    const recap = computeBackgroundRecap({
      sessions: [session('s2', T0 + 100 * S, T0 + 160 * S), session('s1', T0, T0 + 60 * S)],
      tasks: [task('long', 's1', 'done', T0 + 200 * S), task('mid', 's1', 'done', T0 + 130 * S)],
    });
    // mid 在 s2 进行中做完，已在 s2 顶部提醒过；long 在 s2 结束后才做完
    expect(ids(recap?.done)).toEqual(['long']);
  });

  it('在跑（或异常退出未收尾）的会话没有结束时刻：既不当水位，它的任务也不算', () => {
    const recap = computeBackgroundRecap({
      sessions: [session('stale', T0 + 400 * S), session('s1', T0, T0 + 60 * S)],
      tasks: [task('o', 'stale', 'done', T0 + 500 * S), task('p', 's1', 'failed', T0 + 450 * S)],
    });
    expect(recap?.done).toEqual([]);
    expect(ids(recap?.failed)).toEqual(['p']);
  });

  it('确认水位：只提醒确认之后才完成的', () => {
    const input = {
      sessions: [session('s1', T0, T0 + 60 * S)],
      tasks: [task('m', 's1', 'done', T0 + 100 * S), task('n', 's1', 'done', T0 + 200 * S)],
    };
    expect(ids(computeBackgroundRecap(input)?.done)).toEqual(['m', 'n']);
    expect(ids(computeBackgroundRecap({ ...input, ackedThrough: T0 + 100 * S })?.done)).toEqual(['n']);
    expect(computeBackgroundRecap({ ...input, ackedThrough: T0 + 200 * S })).toBeNull();
  });
});

describe('computeBackgroundRecap：定时任务（origin.kind=cron，不挂会话）', () => {
  const s1 = session('s1', T0, T0 + 60 * S);

  it('水位之后做完 / 没做成的计入（不看会话号）；水位之前做完的不计', () => {
    const recap = computeBackgroundRecap({
      sessions: [s1],
      tasks: [cronTask('before', 'done', T0 + 30 * S), cronTask('after', 'done', T0 + 120 * S), cronTask('broke', 'failed', T0 + 130 * S)],
    });
    expect(ids(recap?.done)).toEqual(['after']);
    expect(ids(recap?.failed)).toEqual(['broke']);
    expect(recap?.latestAt).toBe(T0 + 130 * S);
    // 刚好落在水位上的也不算（与会话任务同口径：严格晚于水位）
    expect(computeBackgroundRecap({ sessions: [s1], tasks: [cronTask('edge', 'done', T0 + 60 * S)] })).toBeNull();
  });

  it('子任务 / 已取消 / 已销毁 / 还在跑的不计：只提醒定时任务发起的顶层任务', () => {
    const parent = cronTask('parent', 'done', T0 + 150 * S);
    const child: TaskSummary = { ...cronTask('child', 'done', T0 + 140 * S), parentTaskId: 'parent', mode: 'subtask' };
    const orphanChild: TaskSummary = { ...cronTask('orphan_child', 'failed', T0 + 140 * S), parentTaskId: 'gone', mode: 'subtask' };
    const recap = computeBackgroundRecap({
      sessions: [s1],
      tasks: [
        parent,
        child,
        orphanChild,
        cronTask('cancelled', 'cancelled', T0 + 120 * S),
        cronTask('destroyed', 'destroyed', T0 + 120 * S),
        cronTask('running', 'running', T0 + 120 * S),
        cronTask('pending', 'pending', T0 + 120 * S),
      ],
    });
    expect(ids(recap?.done)).toEqual(['parent']);
    expect(recap?.failed).toEqual([]);
    expect(computeBackgroundRecap({ sessions: [s1], tasks: [child, orphanChild, cronTask('cancelled', 'cancelled', T0 + 120 * S)] })).toBeNull();
  });

  it('没有已结束会话时按 ackedThrough 计入：从没确认过全算，确认过的只算其后完成的', () => {
    const tasks = [cronTask('m', 'done', T0 + 100 * S), cronTask('n', 'failed', T0 + 200 * S)];
    const fresh = computeBackgroundRecap({ sessions: [], tasks });
    expect(ids(fresh?.done)).toEqual(['m']);
    expect(ids(fresh?.failed)).toEqual(['n']);
    expect(fresh?.latestAt).toBe(T0 + 200 * S);
    // 还一个会话都没结束过：提醒行不说「上次会话结束后」
    expect(fresh?.afterSession).toBe(false);
    expect(ids(computeBackgroundRecap({ sessions: [], tasks, ackedThrough: T0 + 100 * S })?.failed)).toEqual(['n']);
    expect(computeBackgroundRecap({ sessions: [], tasks, ackedThrough: T0 + 200 * S })).toBeNull();
    // 只有在跑的会话（没有 endedAt）：同样只看 ackedThrough——会话进行中做完的实时出现在本会话顶部
    expect(ids(computeBackgroundRecap({ sessions: [session('live', T0 + 50 * S)], tasks, ackedThrough: T0 + 100 * S })?.failed)).toEqual(['n']);
  });

  it('会话进行中做完：实时出现在本会话顶部；本会话一结束就不再出现（每个只提醒一次）', () => {
    const tasks = [cronTask('j', 'done', T0 + 250 * S)];
    expect(ids(computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S), s1], tasks })?.done)).toEqual(['j']);
    expect(computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S, T0 + 300 * S), s1], tasks })).toBeNull();
  });

  it('会话之外做完：开始页与下一个会话进行中都提醒，那个会话一结束就不再出现', () => {
    const tasks = [cronTask('nightly', 'done', T0 + 150 * S)];
    expect(ids(computeBackgroundRecap({ sessions: [s1], tasks })?.done)).toEqual(['nightly']);
    expect(computeBackgroundRecap({ sessions: [s1], tasks })?.afterSession).toBe(true);
    expect(ids(computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S), s1], tasks })?.done)).toEqual(['nightly']);
    expect(computeBackgroundRecap({ sessions: [session('s2', T0 + 200 * S, T0 + 300 * S), s1], tasks })).toBeNull();
  });

  it('与「让后台做完」的任务同一套水位、合在一行按完成先后列；多个时「去看看」进任务列表', () => {
    const recap = computeBackgroundRecap({
      sessions: [s1],
      tasks: [task('left', 's1', 'done', T0 + 150 * S), cronTask('daily', 'done', T0 + 90 * S), cronTask('old', 'done', T0 + 10 * S)],
    })!;
    expect(ids(recap.done)).toEqual(['daily', 'left']);
    expect(recapTarget(recap)).toBe('/tasks');
    const single = computeBackgroundRecap({ sessions: [s1], tasks: [cronTask('task_cron1', 'done', T0 + 90 * S)] })!;
    expect(recapTarget(single)).toBe('/tasks/task_cron1');
  });
});

describe('recapItems / recapTarget', () => {
  const sessions = [session('s1', T0, T0 + 60 * S)];

  it('先列做完的、再列没做成的，最多 3 条，其余记 more', () => {
    const recap = computeBackgroundRecap({
      sessions,
      tasks: [
        task('f1', 's1', 'failed', T0 + 61 * S),
        task('d1', 's1', 'done', T0 + 62 * S),
        task('d2', 's1', 'done', T0 + 63 * S),
        task('f2', 's1', 'failed', T0 + 64 * S),
        task('d3', 's1', 'done', T0 + 65 * S),
      ],
    })!;
    expect(recapItems(recap)).toEqual({ items: ['d1', 'd2', 'd3'], more: 2 });
  });

  it('摘要压空白、按字符截断（不切半个 emoji）', () => {
    const long = `${'订'.repeat(RECAP_ITEM_MAX_CHARS - 1)}🎉尾巴`;
    const recap = computeBackgroundRecap({
      sessions,
      tasks: [task('a', 's1', 'done', T0 + 70 * S, '  查一下\n明天   北京天气  '), task('b', 's1', 'done', T0 + 80 * S, long)],
    })!;
    expect(recapItems(recap).items).toEqual(['查一下 明天 北京天气', `${'订'.repeat(RECAP_ITEM_MAX_CHARS - 1)}🎉…`]);
  });

  it('只有一个任务直达任务页，多个进任务列表', () => {
    const one = computeBackgroundRecap({ sessions, tasks: [task('task_a1', 's1', 'failed', T0 + 70 * S)] })!;
    expect(recapTarget(one)).toBe('/tasks/task_a1');
    const two = computeBackgroundRecap({ sessions, tasks: [task('a', 's1', 'done', T0 + 70 * S), task('b', 's1', 'failed', T0 + 80 * S)] })!;
    expect(recapTarget(two)).toBe('/tasks');
  });
});

describe('useBackgroundRecapAck', () => {
  it('确认水位只进不退（先点了后完成的，再点早完成的不回退），并写进本机存储', () => {
    const store = useBackgroundRecapAck;
    store.setState({ ackedThrough: 0 });
    store.getState().acknowledge(T0 + 200 * S);
    store.getState().acknowledge(T0 + 100 * S);
    expect(store.getState().ackedThrough).toBe(T0 + 200 * S);
    expect(JSON.parse(storage.get('cpm-admin.background-recap') ?? '{}')).toMatchObject({ state: { ackedThrough: T0 + 200 * S } });
  });
});

describe('groupTasks：会话结束后又做完的记在组头', () => {
  it('只数会话结束后才做完的（会话里做完的、没做成的不数）', () => {
    const [group] = groupTasks(
      [task('in', 's1', 'done', T0 + 30 * S), task('after', 's1', 'done', T0 + 120 * S), task('failed', 's1', 'failed', T0 + 130 * S)],
      [session('s1', T0, T0 + 60 * S)],
      undefined,
    );
    expect(group?.kind).toBe('closed');
    expect(group?.meta).toContain('会话结束后又做完 1 个');
  });

  it('父任务被筛掉、单独成行的子任务不算进「又做完」', () => {
    const [group] = groupTasks(
      [{ ...task('child', 's1', 'done', T0 + 120 * S), parentTaskId: 'filtered_out', mode: 'subtask' }, task('after', 's1', 'done', T0 + 130 * S)],
      [session('s1', T0, T0 + 60 * S)],
      undefined,
    );
    expect(group?.tasks.map((item) => item.id).sort()).toEqual(['after', 'child']);
    expect(group?.meta).toContain('会话结束后又做完 1 个');
  });

  it('全在会话里做完：组头不加这一笔', () => {
    const [group] = groupTasks([task('in', 's1', 'done', T0 + 30 * S)], [session('s1', T0, T0 + 60 * S)], undefined);
    expect(group?.meta).not.toContain('会话结束后');
  });
});
