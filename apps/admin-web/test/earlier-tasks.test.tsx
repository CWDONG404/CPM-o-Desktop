/**
 * 任务页「加载更早的任务」（store/earlierTasks.ts + pages/TasksPage.tsx）。假 /api/v1 服务端（mockApi）：
 * GET /tasks 不带参数 = 内存窗口；带 before / beforeId / limit = 库翻页（与 core task-events.ts taskPage 同序同游标：
 * createdAt 新→旧、同刻 id 大→小；还在内存里的给实时视图）。
 * 内存窗口故意在 createdAt 上不连续：最近 20 个定时任务 + 一棵早得多、但最后活动很新的语音任务树（父任务 + 两个子任务）
 * + 一个在跑的；比那棵老树新的 130 个定时任务都已移出内存——拿列表里最老任务的 createdAt 当游标会整段漏掉它们。
 * - 翻库：第一次从最新翻、按 id 去重、只收终态；一次点击凑够一批新的顶层任务（子任务 / 重复的不算数）就停在那一条，下次接着翻；
 *   库到底就停；多页才凑够时连翻；服务端不认游标时不原地打转；失败不动游标、重试从同一处翻；清掉之后才回来的结果作废；
 * - 合并：内存列表优先；收下的终态任务移出内存后照样在；点过之后内存列表里落了终态的也收下；删会话忘掉它的任务；
 *   离开任务页超过 5 分钟清掉，期间回来接着用；
 * - 页面：翻出的老任务按会话 / 定时任务归组、子任务折叠；计数「已加载 N 个任务」→ 翻到底后「共 N 个任务」；
 *   底部按钮 / 结果 / 口径与失败重试；筛选的口径说明。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionListItem } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const bag = new Map<string, string>();
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 0,
    clearInterval: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '', hash: '' },
    localStorage: {
      getItem: (key: string) => bag.get(key) ?? null,
      setItem: (key: string, value: string) => void bag.set(key, value),
      removeItem: (key: string) => void bag.delete(key),
    },
  };
});

import TasksPage from '../src/pages/TasksPage';
import { EARLIER_TASKS_KEEP_MS, fetchEarlierBatch, holdEarlierTasks, mergeEarlierTasks, useEarlierTasks } from '../src/store/earlierTasks';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import type { TaskSummary } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';
import { NOT_FOUND, mockApi, type MockApi, type RouteHandler } from './helpers/mockApi';

const zh = getMessages('zh-CN');
const MIN = 60_000;
const T0 = Date.UTC(2026, 9, 16, 1, 0, 0);

const task = (id: string, createdAt: number, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  request: `请求 ${id}`,
  mode: 'default',
  status: 'done',
  rounds: 1,
  createdAt,
  updatedAt: createdAt + 30_000,
  pendingSends: 0,
  openPipes: 0,
  ...extra,
});
const cronId = (index: number): string => `task_c${String(index).padStart(3, '0')}`;
const cron = (index: number): TaskSummary => task(cronId(index), T0 + index * MIN, { request: `定时汇总第 ${index} 次`, origin: { kind: 'cron', jobId: 'cron_daily' } });
/** from 到 to（含两头）的定时任务 id，新→旧。 */
const cronIds = (from: number, to: number): string[] => Array.from({ length: from - to + 1 }, (_, offset) => cronId(from - offset));

/** 库序：createdAt 新→旧、同刻 id 大→小。 */
const byDbOrder = (rows: readonly TaskSummary[]): TaskSummary[] =>
  [...rows].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

/** 库：150 个定时任务（每分钟一个）+ 一棵老语音任务树（父 + 两个子任务）+ 更老的一个失败任务 + 一个在跑的。 */
const CRON = Array.from({ length: 150 }, (_, index) => cron(index));
const OLD_PARENT = task('task_old_p', T0 - 10 * MIN, { request: '整理上周的会议纪要', sessionId: 'sess_old', result: '纪要整理好了', updatedAt: T0 + 140 * MIN });
const OLD_CHILD_A = task('task_old_c1', T0 - 9 * MIN, { request: '纪要甲', mode: 'subtask', sessionId: 'sess_old', parentTaskId: 'task_old_p' });
const OLD_CHILD_B = task('task_old_c2', T0 - 8 * MIN, { request: '纪要乙', mode: 'subtask', sessionId: 'sess_old', parentTaskId: 'task_old_p' });
const OLD_FAILED = task('task_old_x', T0 - 20 * MIN, { request: '订下周的会议室', sessionId: 'sess_old', status: 'failed', error: '会议室系统超时' });
const LIVE = task('task_live', T0 + 150 * MIN, { request: '查明天的天气', sessionId: 'sess_live', status: 'running' });
const DB: TaskSummary[] = [...CRON, OLD_PARENT, OLD_CHILD_A, OLD_CHILD_B, OLD_FAILED, LIVE];
/** 内存窗口：最近 20 个定时任务 + 老语音任务树（最后活动很新，整棵还在）+ 在跑的；c000–c129 与老失败任务已移出内存。 */
const MEMORY: TaskSummary[] = byDbOrder([...CRON.slice(130), OLD_PARENT, OLD_CHILD_A, OLD_CHILD_B, LIVE]);

const session = (sessionId: string, title: string, startedAt: number): SessionListItem => ({
  sessionId,
  inputMode: 'duplex',
  modelState: 'listen',
  toolCallCount: 0,
  firstReplyMs: 0,
  startedAt,
  endedAt: startedAt + 5 * MIN,
  durationMs: 5 * MIN,
  unitCount: 300,
  utteranceCount: 4,
  forkPath: 'root',
  status: 'closed',
  pinned: false,
  title,
  titleSource: 'auto-user',
  groupId: 'default',
  archived: false,
});
const SESSIONS = [session('sess_live', '明天的安排', T0 + 149 * MIN), session('sess_old', '上周例会', T0 - 30 * MIN)];

/** GET /tasks：不带参数回内存窗口；带翻页参数按库序翻库，在内存里的给实时视图。 */
function serveTasks(db: () => readonly TaskSummary[], memory: () => readonly TaskSummary[]): RouteHandler {
  return (url) => {
    const params = url.searchParams;
    if (!params.has('limit') && !params.has('before')) return byDbOrder(memory());
    const before = params.get('before');
    const beforeId = params.get('beforeId');
    const limit = Number(params.get('limit') ?? '50');
    const live = new Map(memory().map((item) => [item.id, item]));
    return byDbOrder(db())
      .filter((row) => before === null || row.createdAt < Number(before) || (beforeId !== null && row.createdAt === Number(before) && row.id < beforeId))
      .slice(0, limit)
      .map((row) => live.get(row.id) ?? row);
  };
}

const pageUrl = (after?: TaskSummary, limit = 200): string =>
  after === undefined ? `/api/v1/tasks?limit=${limit}` : `/api/v1/tasks?before=${after.createdAt}&beforeId=${after.id}&limit=${limit}`;

let api: MockApi | undefined;
const state = () => useEarlierTasks.getState();
const loadMore = (listed: readonly TaskSummary[] = MEMORY): Promise<void> => state().loadMore(listed);

/** 静态渲染读 store 的初始状态：把此刻的状态播种进去。 */
function seedEarlierFromStore(): void {
  const { loaded, cursor, started, exhausted, loading, error, lastAdded } = state();
  seedStore(useEarlierTasks, { loaded, cursor, started, exhausted, loading, error, lastAdded });
}

function renderTasksPage(listed: TaskSummary[]): { html: string; text: string } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['tasks'], listed);
  client.setQueryData(['sessions', 50], SESSIONS);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/tasks']}>
        <TasksPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { html, text: html.replace(/<[^>]+>/g, '') };
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null });
  state().reset();
  seedEarlierFromStore();
});
afterEach(() => {
  api?.restore();
  api = undefined;
});

describe('加载更早的任务：翻库', () => {
  it('第一次从最新开始翻（不拿列表里最老任务当游标）：比老树新、已移出内存的定时任务翻得到；内存里的不算新的、在跑的不收', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    await loadMore();
    expect(api.calls).toEqual([pageUrl()]);
    // 一批 = 50 个新的顶层任务：c129 → c080，凑够就停在 c080
    expect(state().lastAdded).toEqual(cronIds(129, 80));
    expect(state().cursor).toEqual({ createdAt: CRON[80]!.createdAt, id: cronId(80) });
    expect(state().exhausted).toBe(false);
    // 这些都比内存列表里最老的任务（老语音树）新：拿它的 createdAt 当游标只会翻到更老的
    expect(CRON[80]!.createdAt).toBeGreaterThan(OLD_PARENT.createdAt);
    // 收下翻到的终态任务（含此刻还在内存列表里的 c130–c149），没到终态的不收
    expect(state().loaded.has(cronId(149))).toBe(true);
    expect(state().loaded.has('task_live')).toBe(false);
    expect(state().loaded.has(cronId(79))).toBe(false);
    expect(state().loaded.size).toBe(70);
  });

  it('下次点击从停下的那一条接着翻；子任务与已在列表里的不算数；库到底就停，之后不再请求', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    await loadMore();
    await loadMore();
    expect(api.calls.at(-1)).toBe(pageUrl(CRON[80]));
    expect(state().lastAdded).toEqual(cronIds(79, 30));
    expect(state().exhausted).toBe(false);
    await loadMore();
    expect(api.calls.at(-1)).toBe(pageUrl(CRON[30]));
    // 老语音树（父 + 子任务）在内存列表里：收下但不算新的；子任务本来就不算数；老失败任务是新的
    expect(state().lastAdded).toEqual([...cronIds(29, 0), 'task_old_x']);
    expect(state().exhausted).toBe(true);
    expect(['task_old_p', 'task_old_c1', 'task_old_c2', 'task_old_x'].every((id) => state().loaded.has(id))).toBe(true);
    await loadMore();
    expect(api.calls).toHaveLength(3);
  });

  it('一页凑不够就连着翻（每页 20 条：第一页全是内存里的或在跑的）', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    const batch = await fetchEarlierBatch({ known: new Set(MEMORY.map((item) => item.id)), batch: 10, pageLimit: 20 });
    expect(api.calls).toEqual([pageUrl(undefined, 20), pageUrl(CRON[131], 20)]);
    expect(batch.added).toEqual(cronIds(129, 120));
    expect(batch.settled.map((item) => item.id)).toEqual(cronIds(149, 120));
    expect(batch.cursor).toEqual({ createdAt: CRON[120]!.createdAt, id: cronId(120) });
    expect(batch.exhausted).toBe(false);
  });

  it('服务端不认游标（每页回同一段）：不原地打转，当到底', async () => {
    api = mockApi({ '/api/v1/tasks': () => byDbOrder(DB).slice(0, 5) });
    const batch = await fetchEarlierBatch({ known: new Set(), pageLimit: 5 });
    expect(api.calls).toHaveLength(2);
    expect(batch.exhausted).toBe(true);
    expect(batch.added).toEqual(cronIds(149, 146));
  });

  it('翻库失败：这次什么都不算、游标不动，重试从同一处翻', async () => {
    let broken = false;
    const serve = serveTasks(() => DB, () => MEMORY);
    api = mockApi({ '/api/v1/tasks': (url) => (broken ? NOT_FOUND : serve(url)) });
    await loadMore();
    const before = { cursor: state().cursor, size: state().loaded.size, lastAdded: state().lastAdded };
    broken = true;
    await loadMore();
    expect(state().error).toContain('not found');
    expect(state().loading).toBe(false);
    expect({ cursor: state().cursor, size: state().loaded.size, lastAdded: state().lastAdded }).toEqual(before);
    broken = false;
    await loadMore();
    expect(api.calls.slice(-2)).toEqual([pageUrl(CRON[80]), pageUrl(CRON[80])]);
    expect(state().error).toBeUndefined();
    expect(state().lastAdded).toEqual(cronIds(79, 30));
  });

  it('清掉之后才回来的翻库结果作废', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    const pending = loadMore();
    state().reset();
    await pending;
    expect(state().started).toBe(false);
    expect(state().loading).toBe(false);
    expect(state().loaded.size).toBe(0);
  });
});

describe('加载更早的任务：并入列表', () => {
  it('内存列表优先（更新鲜）；按 id 去重、新→旧；移出内存台账后用收下的那份，不从列表消失', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    await loadMore();
    const fresher = MEMORY.map((item) => (item.id === cronId(140) ? { ...item, lastMessage: '迟到的尾巴' } : item));
    const merged = mergeEarlierTasks(fresher, state().loaded);
    expect(merged.find((item) => item.id === cronId(140))?.lastMessage).toBe('迟到的尾巴');
    expect(new Set(merged.map((item) => item.id)).size).toBe(merged.length);
    expect(merged.length).toBe(MEMORY.length + 50);
    expect(merged.map((item) => item.createdAt)).toEqual([...merged.map((item) => item.createdAt)].sort((a, b) => b - a));
    const evicted = mergeEarlierTasks(fresher.filter((item) => item.id !== cronId(140)), state().loaded);
    expect(evicted.find((item) => item.id === cronId(140))).toMatchObject({ status: 'done' });
    // 没加载过时原样返回内存列表
    expect(mergeEarlierTasks(MEMORY, new Map())).toBe(MEMORY);
  });

  it('没到终态的不收：内存列表还没刷新到的新任务，不拿翻库那一刻的快照顶替', async () => {
    const fresh = task('task_new', T0 + 151 * MIN, { sessionId: 'sess_live', status: 'running' });
    api = mockApi({ '/api/v1/tasks': serveTasks(() => [...DB, fresh], () => [...MEMORY, fresh]) });
    await loadMore(MEMORY);
    expect(state().loaded.has('task_new')).toBe(false);
    expect(state().lastAdded).not.toContain('task_new');
  });

  it('点过之后，内存列表里落了终态的任务也收下（之后被移出内存照样在）；没点过不收', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    const settledLive = MEMORY.map((item) => (item.id === 'task_live' ? { ...item, status: 'done' as const, result: '明天晴' } : item));
    state().absorb(settledLive);
    expect(state().loaded.size).toBe(0);
    await loadMore();
    state().absorb(settledLive);
    expect(state().loaded.get('task_live')).toMatchObject({ status: 'done', result: '明天晴' });
    const gone = mergeEarlierTasks(MEMORY.filter((item) => item.id !== 'task_live'), state().loaded);
    expect(gone.find((item) => item.id === 'task_live')).toMatchObject({ status: 'done', result: '明天晴' });
    // 没有新的终态任务时不换状态（不触发重渲染）
    const loaded = state().loaded;
    state().absorb(settledLive);
    expect(state().loaded).toBe(loaded);
  });

  it('删会话：它的任务（库里已删）一并忘掉，别的不动', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    for (let click = 0; click < 3; click++) await loadMore();
    state().forgetSessions(['sess_old']);
    expect([...state().loaded.values()].some((item) => item.sessionId === 'sess_old')).toBe(false);
    expect(state().loaded.has(cronId(0))).toBe(true);
    expect(state().lastAdded).toBeUndefined();
  });

  it('离开任务页超过 5 分钟清掉、回来从头开始；期间回来接着用', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    await loadMore();
    vi.useFakeTimers();
    try {
      holdEarlierTasks()();
      vi.advanceTimersByTime(EARLIER_TASKS_KEEP_MS - 1);
      const release = holdEarlierTasks();
      vi.advanceTimersByTime(EARLIER_TASKS_KEEP_MS);
      expect(state().started).toBe(true);
      release();
      vi.advanceTimersByTime(EARLIER_TASKS_KEEP_MS);
      expect(state().started).toBe(false);
      expect(state().loaded.size).toBe(0);
      expect(state().cursor).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('加载更早的任务：任务页', () => {
  it('没点过：只有内存窗口，计数写「已加载」，底部按钮 + 口径；筛选的口径说明', () => {
    const { html, text } = renderTasksPage(MEMORY);
    // 20 个定时任务 + 老语音父任务 + 在跑的；子任务不算
    expect(text).toContain('已加载 22 个任务');
    expect(text).not.toContain('共 22 个任务');
    expect(html).toContain('cpm-tasks-earlier');
    // 列表在卡片里滚：页面是定高 flex 布局，卡片要是 overflow:hidden，任务一多底部按钮就够不着
    expect(html).toMatch(/class="cpm-card cpm-tasks-list" style="[^"]*overflow-y:auto/);
    expect(text).toContain('加载更早的任务');
    expect(text).toContain('更早的任务还在本地库里；分组、筛选和计数只算已加载的');
    expect(html).toContain('title="进行中的任务一直在列表里（不会移出内存），这个数是全的"');
    expect(html).toContain('title="只数已加载的任务；更早的失败任务点列表底部「加载更早的任务」翻出来"');
    expect(text).not.toContain('定时汇总第 129 次');
  });

  it('点过一次：翻出的定时任务并入「定时任务」组，计数涨上去，底部报这次翻出几个', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    await loadMore();
    seedEarlierFromStore();
    const { text } = renderTasksPage(MEMORY);
    expect(text).toContain('已加载 72 个任务');
    expect(text).toContain('定时汇总第 129 次');
    expect(text).toContain('定时汇总第 80 次');
    expect(text).not.toContain('定时汇总第 79 次');
    // 「定时任务」一组：内存里的 20 个 + 翻出来的 50 个
    expect(text).toContain('70 个任务');
    expect(text).toContain('又翻出 50 个更早的任务，已并入上面各组；分组、筛选和计数只算已加载的');
  });

  it('翻到底：计数改「共 N 个任务」、按钮收起；老语音任务按会话归组、子任务折叠；老失败任务不进「需要你看一眼」', async () => {
    api = mockApi({ '/api/v1/tasks': serveTasks(() => DB, () => MEMORY) });
    for (let click = 0; click < 3; click++) await loadMore();
    seedEarlierFromStore();
    const { html, text } = renderTasksPage(MEMORY);
    // 150 个定时任务 + 老语音父任务 + 老失败任务 + 在跑的
    expect(text).toContain('共 153 个任务');
    expect(text).not.toContain('已加载 153 个任务');
    expect(text).not.toContain('加载更早的任务');
    expect(text).toContain('又翻出 31 个更早的任务，已并入上面各组；已经翻到最早的任务，列表里就是全部任务');
    expect(html).toContain('title="已经翻到最早的任务，这个数是全的"');
    expect(text).toContain('上周例会');
    expect(text).toContain('订下周的会议室');
    expect(text).toContain(zh.chat.subtasks.count(2, 2));
    expect(text).not.toContain('纪要甲');
    expect(text).toContain('失败 1');
    expect(text).not.toContain('需要你看一眼');
  });

  it('翻库失败：底部报原因、按钮变「重试」', async () => {
    let broken = false;
    const serve = serveTasks(() => DB, () => MEMORY);
    api = mockApi({ '/api/v1/tasks': (url) => (broken ? NOT_FOUND : serve(url)) });
    await loadMore();
    broken = true;
    await loadMore();
    seedEarlierFromStore();
    const { text } = renderTasksPage(MEMORY);
    expect(text).toContain('加载更早的任务失败：not found: /api/v1/tasks');
    // antd 给两个汉字的按钮文字中间补一个空格
    expect(text).toMatch(/重\s?试/);
    expect(text).toContain('已加载 72 个任务');
  });

  it('库是空的：照旧「还没有后台任务」，不出底部按钮', () => {
    const { html, text } = renderTasksPage([]);
    expect(text).toContain('还没有后台任务');
    expect(html).not.toContain('cpm-tasks-earlier');
  });
});
