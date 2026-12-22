/**
 * 终态任务的内存淘汰：BrainCenter 内存台账里哪些任务该移出内存（纯计算，BrainCenter.evictTerminalTasks 执行）。
 *
 * 为什么要淘汰：按任务 id 的内存台账（任务表、中间消息环、进度快照、父子关系、重传去重索引…）原本只增不减，只有删会话时才清。
 * 对外接口和定时任务会让它持续变大（每分钟一次的定时任务一天就多 1440 个任务对象和消息环），GET /tasks 返回的全量也越来越大。
 * 淘汰只动内存，brain_tasks / brain_task_events 仍在库里。读路径（getTask / snapshot / messages / listPage /
 * 对外接口的 observe / waitForTask）找不到内存里的任务时回落库。
 *
 * 口径：
 * - 淘汰单位是一棵任务树：顶层任务和它用 run_subtask 派出的子任务一起留、一起走。只留一半的话，「子任务 k/N」和任务页的
 *   折叠子行会对不上。父任务已经不在内存的孤儿子任务自成一棵。
 * - 两类分开算，各保留最近 retain 棵：对话任务（语音会话发起）和程序发起的任务（定时任务、规则闸、对外接口，包括对外会话
 *   bsess_* 的每一轮）。程序发起的任务可能很密，混在一起算会把对话任务挤出内存；而新会话的开场回顾、前端的「下次会话提醒」
 *   和任务页都要靠内存列表找到上一会话的任务。
 * - 「最近」按整棵树的最后活动时间（树内 updatedAt 的最大值）排。刚收尾的长任务因此排在最前，不会一完成就被移走：
 *   终态总线消息是经微任务派发的，订阅方（交互桥收尾回填、对外等待）收到时还要从内存里读这个任务。
 * - 这几种不淘汰：
 *   - 树里还有没到终态的任务（含停止中）。前台管道只可能在这些任务上没闭合；终态任务的 pipes 只是收尾那一刻的名单，
 *     交互桥收尾时已逐条闭合（结论 / 【忽略】 / 取消文案）。
 *   - 所属会话还开着（task-session 实时状态）。委派路由、tool_call_id 重传去重、回填、进度追问、展示内容块都只在开着的会话里
 *     按任务号回头找任务。
 *   - 收尾还没跑完（ReAct 循环或停止落定段还在）。
 * - 滞回：某一类超过 retain + retain/10 才动手，一次裁回 retain。force（测试 / 手动触发）只要超过 retain 就裁。
 */
import { isApiSessionId } from './api-sessions';

/** 淘汰判定要看的任务字段（DelegateTask 的子集，便于单测构造）。 */
export interface EvictionTaskLike {
  id: string;
  status: string;
  sessionId?: string;
  parentTaskId?: string;
  createdAt: number;
  updatedAt: number;
}

/** 保留窗口的两类：对话任务 / 程序发起的任务（各自保留最近 retain 棵任务树）。 */
export type RetentionClass = 'conversation' | 'program';

export interface TaskEvictionOptions {
  /** 每一类保留的任务树棵数。 */
  retain: number;
  /** 会话此刻是否开着（开着的会话名下的任务不淘汰）。 */
  isLiveSession: (sessionId: string) => boolean;
  /** 任务的收尾是否还在跑（ReAct 循环 / 停止落定段还没退出）。 */
  isSettling: (taskId: string) => boolean;
  /** 不看滞回：超过 retain 就裁（测试 / 手动触发）。 */
  force?: boolean;
}

/** 终态（与 brain 的 isTerminal 同口径）。 */
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'destroyed']);
/** 找根任务时沿 parentTaskId 最多走几步（子任务不能再派子任务，正常只有一层；防脏数据成环）。 */
const ROOT_HOPS_MAX = 8;

interface TaskTree<T extends EvictionTaskLike> {
  root: T;
  members: T[];
  lastActivity: number;
}

/** 任务树所属的保留类别：带语音会话号的是对话任务，其余（没有会话 / 对外会话）是程序发起的任务。 */
export function retentionClassOf(root: Pick<EvictionTaskLike, 'sessionId'>): RetentionClass {
  return root.sessionId !== undefined && !isApiSessionId(root.sessionId) ? 'conversation' : 'program';
}

/** 触发线：超过它才动手（滞回 10%，至少多 1 棵）。 */
export function evictionTrigger(retain: number): number {
  return retain + Math.max(1, Math.ceil(retain / 10));
}

/** 按根任务把台账分成任务树（父任务不在台账里的子任务自成一棵）。 */
function groupTrees<T extends EvictionTaskLike>(tasks: Iterable<T>): Array<TaskTree<T>> {
  const byId = new Map<string, T>();
  for (const task of tasks) byId.set(task.id, task);
  const trees = new Map<string, TaskTree<T>>();
  for (const task of byId.values()) {
    let root = task;
    for (let hop = 0; hop < ROOT_HOPS_MAX && root.parentTaskId !== undefined; hop++) {
      const parent = byId.get(root.parentTaskId);
      if (parent === undefined || parent === task) break;
      root = parent;
    }
    const tree = trees.get(root.id);
    if (tree === undefined) trees.set(root.id, { root, members: [task], lastActivity: task.updatedAt });
    else {
      tree.members.push(task);
      tree.lastActivity = Math.max(tree.lastActivity, task.updatedAt);
    }
  }
  return [...trees.values()];
}

/** 新→旧：最后活动时间，其次根任务创建时间，最后按 id（排序稳定可复现）。 */
function newerFirst<T extends EvictionTaskLike>(a: TaskTree<T>, b: TaskTree<T>): number {
  return b.lastActivity - a.lastActivity || b.root.createdAt - a.root.createdAt || (a.root.id < b.root.id ? 1 : a.root.id > b.root.id ? -1 : 0);
}

/**
 * 算出这次该移出内存的任务 id（整棵树一起，含子任务）。哪一类都没超过触发线时返回空数组。
 * 保留名额按全部任务树排（进行中的也占名额），只有排在名额之外、而且可淘汰的树才移走；
 * 排在名额之外但不可淘汰的（进行中 / 会话开着 / 收尾未完）留在内存，下次再看。
 */
export function planTaskEviction<T extends EvictionTaskLike>(tasks: Iterable<T>, options: TaskEvictionOptions): string[] {
  const retain = Math.max(0, Math.floor(options.retain));
  const trigger = options.force === true ? retain : evictionTrigger(retain);
  const byClass = new Map<RetentionClass, Array<TaskTree<T>>>();
  for (const tree of groupTrees(tasks)) {
    const kind = retentionClassOf(tree.root);
    const list = byClass.get(kind);
    if (list === undefined) byClass.set(kind, [tree]);
    else list.push(tree);
  }
  const liveSessions = new Map<string, boolean>();
  const sessionLive = (sessionId: string): boolean => {
    let live = liveSessions.get(sessionId);
    if (live === undefined) {
      live = options.isLiveSession(sessionId);
      liveSessions.set(sessionId, live);
    }
    return live;
  };
  const evictable = (tree: TaskTree<T>): boolean =>
    tree.members.every((task) => TERMINAL_STATUSES.has(task.status) && !options.isSettling(task.id)) &&
    (tree.root.sessionId === undefined || !sessionLive(tree.root.sessionId));
  const evicted: string[] = [];
  for (const list of byClass.values()) {
    if (list.length <= trigger) continue;
    list.sort(newerFirst);
    for (const tree of list.slice(retain)) {
      if (!evictable(tree)) continue;
      for (const task of tree.members) evicted.push(task.id);
    }
  }
  return evicted;
}
