/**
 * 任务页「加载更早的任务」（pages/TasksPage.tsx）：GET /tasks 不带参数只给内存台账——进行中的、还开着的会话里的，
 * 加上对话任务 / 程序发起的任务（定时 / 规则闸 / 对外接口）各最近 200 棵任务树（按树内最后活动时间排，见
 * 「内存台账有界」口径）；更早的任务只在库里（brain_tasks），点一下按需翻库并入列表。
 *
 * 口径（纯函数 fetchEarlierBatch / mergeEarlierTasks，单测 test/earlier-tasks.test.tsx）：
 * - 内存窗口在 createdAt 上不连续（两类分开保留、按最后活动排），列表里最老任务的 createdAt 不能当游标：
 *   第一次从最新开始翻（GET /tasks?limit=，库序 createdAt 新→旧、同刻 id 大→小），之后从上一次停下的那一条接着翻（before / beforeId）；
 * - 按 id 与内存列表去重，内存列表优先（5 秒刷新，更新鲜）；
 * - 翻到的只收终态任务：没到终态的任务不会被移出内存台账（重启时库里没到终态的行一律收口为 failed），一定在内存列表里——
 *   这一刻不在只是列表还没刷新到，不拿翻库这一刻的快照顶替（它之后变了、被移出内存时会留下一份过时的「进行中」）；
 * - 一次点击翻到至少多出一批（EARLIER_TASKS_BATCH 个）新的顶层任务或库到底为止：「新」= 既不在内存列表、也不在已加载里；
 *   子任务跟着并入、不算数（计数只含顶层任务）；凑够一批就停在那一条，下次从它后面接着翻；
 * - 收下的终态任务都记着（含翻到时还在内存列表里的、点过之后在内存列表里落了终态的）：之后它们被移出内存台账，
 *   列表里照样有，不在中间留洞；
 * - 删会话时把这些会话的任务一并忘掉（库里已删，见 forgetSessions 的调用方）；离开任务页超过 EARLIER_TASKS_KEEP_MS
 *   清掉、回来从头开始（进任务详情再回来还在）。
 */
import { create } from 'zustand';
import { fetchTaskPage, type TaskPageQuery } from '../api/admin';
import type { TaskSummary } from '../types/api';
import { SETTLED_TASK_STATUSES, isSubtask } from './taskGroups';

/** 一次点击至少新并入多少个顶层任务（不够就接着翻，直到库到底）。 */
export const EARLIER_TASKS_BATCH = 50;
/** 每次请求的条数（后端上限 200）。 */
const EARLIER_TASKS_PAGE_LIMIT = 200;
/** 一次点击最多翻几页：库里几乎全是子任务这类极端情况下不至于一直翻（游标照样前进，下次点击接着翻）。 */
const EARLIER_TASKS_MAX_PAGES = 50;
/** 离开任务页多久后清掉已加载的更早任务（与 TanStack Query 默认 gcTime 同为 5 分钟）。 */
export const EARLIER_TASKS_KEEP_MS = 5 * 60_000;

/** 翻库游标：库序（createdAt 新→旧、同刻 id 大→小）里上一次处理到的那一条。 */
export interface TaskPageCursor {
  createdAt: number;
  id: string;
}

export interface EarlierBatch {
  /** 翻到的终态任务（库序；含此刻已在内存列表 / 已加载里的——调用方按 id 收下）。 */
  settled: TaskSummary[];
  /** 其中新并入的顶层任务 id（既不在内存列表、也不在已加载里），库序。 */
  added: string[];
  /** 下一次从哪接着翻（这次处理到的最后一条；库是空的就还是传进来的游标）。 */
  cursor: TaskPageCursor | undefined;
  /** 库已到底（不用再翻）。 */
  exhausted: boolean;
}

/** 库序里 task 是否排在 cursor 之后（更早）——与服务端 `created_at < ? OR (created_at = ? AND id < ?)` 同口径。 */
function isAfter(task: Pick<TaskSummary, 'createdAt' | 'id'>, cursor: TaskPageCursor): boolean {
  return task.createdAt < cursor.createdAt || (task.createdAt === cursor.createdAt && task.id < cursor.id);
}

/**
 * 一次点击的翻库：从 cursor（缺省 = 从最新开始）往更早翻，凑够 batch 个新的顶层任务或库到底为止。
 * known = 内存列表 ∪ 已加载的任务 id。请求失败直接抛出：这次什么都不算，调用方保留原游标，重试从同一处翻。
 */
export async function fetchEarlierBatch({
  known,
  cursor: start,
  fetchPage = fetchTaskPage,
  batch = EARLIER_TASKS_BATCH,
  pageLimit = EARLIER_TASKS_PAGE_LIMIT,
  maxPages = EARLIER_TASKS_MAX_PAGES,
}: {
  known: ReadonlySet<string>;
  cursor?: TaskPageCursor;
  fetchPage?: (query: TaskPageQuery) => Promise<TaskSummary[]>;
  batch?: number;
  pageLimit?: number;
  maxPages?: number;
}): Promise<EarlierBatch> {
  const seen = new Set(known);
  const settled: TaskSummary[] = [];
  const added: string[] = [];
  let cursor = start;
  for (let page = 0; page < maxPages; page++) {
    const rows = await fetchPage({ ...(cursor !== undefined ? { before: cursor.createdAt, beforeId: cursor.id } : {}), limit: pageLimit });
    for (const row of rows) {
      // 不往前走（服务端没认游标、又回了同一段）就当到底，免得原地打转
      if (cursor !== undefined && !isAfter(row, cursor)) return { settled, added, cursor, exhausted: true };
      cursor = { createdAt: row.createdAt, id: row.id };
      if (!SETTLED_TASK_STATUSES.includes(row.status)) continue;
      settled.push(row);
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (isSubtask(row)) continue;
      added.push(row.id);
      if (added.length >= batch) return { settled, added, cursor, exhausted: false };
    }
    if (rows.length < pageLimit) return { settled, added, cursor, exhausted: true };
  }
  return { settled, added, cursor, exhausted: false };
}

/** 任务页的任务表 = 内存列表 ∪ 已加载的更早任务（按 id 去重，内存列表优先），createdAt 新→旧。 */
export function mergeEarlierTasks(listed: TaskSummary[], loaded: ReadonlyMap<string, TaskSummary>): TaskSummary[] {
  if (loaded.size === 0) return listed;
  const present = new Set(listed.map((task) => task.id));
  const merged = [...listed];
  for (const task of loaded.values()) if (!present.has(task.id)) merged.push(task);
  return merged.sort((a, b) => b.createdAt - a.createdAt);
}

interface EarlierTasksState {
  /** 已加载的终态任务（id → 视图）。 */
  loaded: ReadonlyMap<string, TaskSummary>;
  /** 下一次从哪接着翻；undefined = 还没翻过（从最新开始）。 */
  cursor: TaskPageCursor | undefined;
  /** 点过「加载更早的任务」（之后内存列表里落了终态的任务也收下）。 */
  started: boolean;
  /** 库已翻到底：列表里就是全部任务。 */
  exhausted: boolean;
  loading: boolean;
  error: string | undefined;
  /** 最近一次点击新并入的顶层任务 id（底部结果提示用）。 */
  lastAdded: readonly string[] | undefined;
  /** 点一次：listed = 此刻的内存任务列表（GET /tasks）。正在翻 / 已到底时不动。 */
  loadMore(listed: readonly TaskSummary[]): Promise<void>;
  /** 点过之后，内存列表里落了终态的任务也收下（它们之后被移出内存台账，列表里照样有）。 */
  absorb(listed: readonly TaskSummary[]): void;
  /** 删了这些会话：它们的任务（库里已删）一并忘掉。 */
  forgetSessions(sessionIds: readonly string[]): void;
  reset(): void;
}

const EMPTY_LOADED: ReadonlyMap<string, TaskSummary> = new Map();
const INITIAL = { loaded: EMPTY_LOADED, cursor: undefined, started: false, exhausted: false, loading: false, error: undefined, lastAdded: undefined };

/** reset 时 +1：清掉之前发出、清掉之后才回来的那次翻库结果作废。 */
let generation = 0;

export const useEarlierTasks = create<EarlierTasksState>()((set, get) => ({
  ...INITIAL,
  loadMore: async (listed) => {
    const state = get();
    if (state.loading || state.exhausted) return;
    const issued = generation;
    set({ loading: true, error: undefined });
    try {
      const batch = await fetchEarlierBatch({ known: new Set([...listed.map((task) => task.id), ...state.loaded.keys()]), cursor: state.cursor });
      if (issued !== generation) return;
      const loaded = new Map(get().loaded);
      for (const task of batch.settled) loaded.set(task.id, task);
      set({ loaded, cursor: batch.cursor, started: true, exhausted: batch.exhausted, loading: false, lastAdded: batch.added });
    } catch (error) {
      if (issued !== generation) return;
      set({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  },
  absorb: (listed) => {
    const state = get();
    if (!state.started) return;
    let next: Map<string, TaskSummary> | undefined;
    for (const task of listed) {
      if (!SETTLED_TASK_STATUSES.includes(task.status) || state.loaded.has(task.id)) continue;
      next ??= new Map(state.loaded);
      next.set(task.id, task);
    }
    if (next !== undefined) set({ loaded: next });
  },
  forgetSessions: (sessionIds) => {
    const gone = new Set(sessionIds);
    const state = get();
    const kept = [...state.loaded.values()].filter((task) => task.sessionId === undefined || !gone.has(task.sessionId));
    if (kept.length !== state.loaded.size) set({ loaded: new Map(kept.map((task) => [task.id, task])), lastAdded: undefined });
  },
  reset: () => {
    generation += 1;
    set(INITIAL);
  },
}));

let keepTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * 任务页挂着期间保住已加载的更早任务：返回卸载回调，离开超过 EARLIER_TASKS_KEEP_MS 才清（回来从头开始）；
 * 期间回来就接着用。用法：useEffect(() => holdEarlierTasks(), [])。
 */
export function holdEarlierTasks(): () => void {
  if (keepTimer !== undefined) clearTimeout(keepTimer);
  keepTimer = undefined;
  return () => {
    keepTimer = setTimeout(() => {
      keepTimer = undefined;
      useEarlierTasks.getState().reset();
    }, EARLIER_TASKS_KEEP_MS);
  };
}
