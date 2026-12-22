/**
 * 任务页分组纯函数：后台任务按语音会话归组——当前会话 / 会话已结束·后台继续 / 已结束 /
 * 定时任务（不挂会话、origin.kind='cron' 的：定时任务到点自动发起）/ 不属于任何会话（其余自动化 / 对外接口触发）；
 * 组内新→旧，组间 当前 > 后台继续 > 其余会话按最近任务，会话组之后依次是「定时任务」组、通用「自动化 / 对外接口触发」组。
 * 会话结束后才在后台做完的任务，组头记一笔「会话结束后又做完 N 个」（开始页 / 对话页的提醒点「去看看」落到这里）。
 * 子任务（后台用 run_subtask 派出，带 parentTaskId）默认折叠在父任务下：父任务在同一份列表里时不单独成行；
 * 父任务不在（被筛掉 / 不在台账）时照常成行、由界面打「子任务」标签。计数类（侧栏角标、会话任务数）只数顶层任务。
 * 单测：test/task-groups.test.ts
 */
import type { SessionListItem } from '@cpmo/protocol';
import { formatClock, sessionDayLabel, sessionDisplayName } from '../api/sessions';
import { useLocaleStore } from '../i18n/locale';
import { getMessages } from '../i18n/messages';
import type { TaskStatus, TaskSummary } from '../types/api';

/** 组名 / 组头副标题的文案（纯函数里同步取当前界面语言；调用组件订阅 useMessages 时会随语言切换重算）。 */
function groupWords(): ReturnType<typeof getMessages>['tasks']['group'] {
  return getMessages(useLocaleStore.getState().locale).tasks.group;
}

export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ['pending', 'running', 'waiting_tool', 'paused'];
const ACTIVE = ACTIVE_TASK_STATUSES;
/** 终态（不会再变）：「子任务 k/N」里的 k、任务页翻库只收这些（store/earlierTasks.ts）。cancelling 不算——还在停。 */
export const SETTLED_TASK_STATUSES: readonly TaskStatus[] = ['done', 'failed', 'cancelled', 'destroyed'];

/** 子任务：后台任务用 run_subtask 派出的（只在后台内部跑，不对前台说话）。 */
export function isSubtask(task: Pick<TaskSummary, 'parentTaskId'>): boolean {
  return task.parentTaskId !== undefined;
}

/** 顶层任务（去掉子任务）：侧栏角标、会话的任务数、开始页「后台在跑」一律只数这些。 */
export function topLevelTasks<T extends Pick<TaskSummary, 'parentTaskId'>>(tasks: readonly T[]): T[] {
  return tasks.filter((task) => !isSubtask(task));
}

/** 父任务 → 子任务（创建序）。 */
export function subtasksByParent(tasks: readonly TaskSummary[]): Map<string, TaskSummary[]> {
  const map = new Map<string, TaskSummary[]>();
  for (const task of tasks) {
    if (task.parentTaskId === undefined) continue;
    map.set(task.parentTaskId, [...(map.get(task.parentTaskId) ?? []), task]);
  }
  for (const list of map.values()) list.sort((a, b) => a.createdAt - b.createdAt);
  return map;
}

export interface TaskGroup {
  key: string;
  title: string;
  meta: string;
  kind: 'current' | 'continuing' | 'closed' | 'orphan';
  sessionId?: string;
  tasks: TaskSummary[];
}

export function groupTasks(tasks: TaskSummary[], sessions: SessionListItem[], activeSessionId: string | undefined): TaskGroup[] {
  const bySession = new Map<string, TaskSummary[]>();
  const cronTasks: TaskSummary[] = [];
  const orphans: TaskSummary[] = [];
  const present = new Set(tasks.map((task) => task.id));
  for (const task of tasks) {
    // 子任务折叠到父任务那一行下（父任务在列表里时）；父任务不在就照常成行
    if (task.parentTaskId !== undefined && present.has(task.parentTaskId)) continue;
    if (task.sessionId !== undefined) bySession.set(task.sessionId, [...(bySession.get(task.sessionId) ?? []), task]);
    // 定时任务到点发起的不挂会话，单独一组（不和对外接口 / 其他自动化混在一起）
    else if (task.origin?.kind === 'cron') cronTasks.push(task);
    else orphans.push(task);
  }
  const groups: TaskGroup[] = [];
  const words = groupWords();
  const sessionById = new Map(sessions.map((item) => [item.sessionId, item]));
  for (const [sessionId, list] of bySession) {
    const session = sessionById.get(sessionId);
    const isCurrent = sessionId === activeSessionId;
    const continuing = !isCurrent && list.some((task) => ACTIVE.includes(task.status));
    const startedAt = session?.startedAt ?? Math.min(...list.map((task) => task.createdAt));
    const endedAt = session?.endedAt;
    const endText = endedAt !== undefined ? `–${formatClock(endedAt)}` : '';
    // 计数只数顶层任务（父任务被筛掉时单独成行的子任务不算「又做完」）
    const doneAfterEnd = endedAt !== undefined ? topLevelTasks(list).filter((task) => task.status === 'done' && task.updatedAt > endedAt).length : 0;
    groups.push({
      key: sessionId,
      sessionId,
      title: session !== undefined ? sessionDisplayName(session) : words.sessionFallback(sessionId.slice(0, 8)),
      meta: `${sessionDayLabel(startedAt)} ${formatClock(startedAt)}${endText}${continuing ? ` · ${words.continued}` : ''}${doneAfterEnd > 0 ? ` · ${words.doneAfterEnd(doneAfterEnd)}` : ''}`,
      kind: isCurrent ? 'current' : continuing ? 'continuing' : 'closed',
      tasks: list.sort((a, b) => b.createdAt - a.createdAt),
    });
  }
  groups.sort((a, b) => {
    const rank = (group: TaskGroup): number => (group.kind === 'current' ? 0 : group.kind === 'continuing' ? 1 : 2);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (b.tasks[0]?.createdAt ?? 0) - (a.tasks[0]?.createdAt ?? 0);
  });
  if (cronTasks.length > 0) {
    groups.push({ key: '__cron', title: words.cron.title, meta: words.cron.meta, kind: 'orphan', tasks: cronTasks.sort((a, b) => b.createdAt - a.createdAt) });
  }
  if (orphans.length > 0) {
    groups.push({ key: '__orphan', title: words.orphan.title, meta: words.orphan.meta, kind: 'orphan', tasks: orphans.sort((a, b) => b.createdAt - a.createdAt) });
  }
  return groups;
}

