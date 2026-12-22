/**
 * 会话列表 / 任务列表共享查询（侧栏、任务页、回放页复用一份缓存）。
 */
import { queryOptions, useQuery } from '@tanstack/react-query';
import { fetchAllTaskPages, fetchSubtasks, fetchTasks } from '../api/admin';
import { apiGet } from '../api/http';
import type { TaskSummary } from '../types/api';
import type { SessionArchivedFilter } from '@cpmo/protocol';
import { fetchSessionGroups, fetchSessions } from '../api/sessions';

const SESSIONS_REFRESH_MS = 5_000;
const TASKS_REFRESH_MS = 5_000;

/**
 * 会话列表；archived 缺省 'all'（老口径，queryKey 也保持 ['sessions', limit] 不变）。
 * 写操作后一律 invalidate ['sessions'] 前缀，各口径的缓存一起刷新。
 */
export function useSessionList(limit = 50, archived: SessionArchivedFilter = 'all') {
  return useQuery({
    queryKey: archived === 'all' ? ['sessions', limit] : ['sessions', limit, archived],
    queryFn: () => fetchSessions(limit, archived),
    refetchInterval: SESSIONS_REFRESH_MS,
    retry: false,
  });
}

/** 用户自建分组（不含默认分组）；写操作后 invalidate ['session-groups']。 */
export function useSessionGroups() {
  return useQuery({ queryKey: ['session-groups'], queryFn: fetchSessionGroups, retry: false, staleTime: 10_000 });
}

export function useTaskList() {
  return useQuery({ queryKey: ['tasks'], queryFn: fetchTasks, refetchInterval: TASKS_REFRESH_MS, retry: false });
}

/**
 * 不在内存任务列表里的任务从库查（任务已移出内存台账：终态淘汰 / 重启回灌之外）——任务详情的子任务面板与所属父任务用；
 * 页面与测试共用同一份 key / 取数函数。这些任务都已收尾，不轮询。
 */
export const storedTaskQueries = {
  /** 某父任务派出的全部子任务（GET /tasks/:id/subtasks：parentTaskId 过滤 + 内存实时视图覆盖）。 */
  children: (parentTaskId: string) =>
    queryOptions({ queryKey: ['task', parentTaskId, 'children'], queryFn: () => fetchSubtasks(parentTaskId), retry: false, staleTime: 60_000 }),
  /** 单个任务（GET /tasks/:id，内存优先、库回落）。 */
  task: (taskId: string) =>
    queryOptions({ queryKey: ['task', taskId], queryFn: () => apiGet<TaskSummary>(`/tasks/${encodeURIComponent(taskId)}`), retry: false, staleTime: 60_000 }),
};
