/**
 * 对话页右栏任务卡展开态（zustand + localStorage 持久化，key 带 delegationId）：默认折叠成一行
 * （状态点 + 标题 + 耗时 + 展开钮），点开后记住，同一会话内刷新也不会又收回去；没点过的任务一律
 * 按折叠算（Record 里没有该 id 时视为 false）。条目数设上限防止老会话的任务 id 在本机无限堆积，
 * 满了淘汰最早写入的一条（纯 FIFO，不按时间戳——够用，不必再引入一张时间表）。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** 最多记住几个任务卡的展开态；超限按写入顺序淘汰最旧的一条。 */
export const TASK_CARD_EXPANDED_MAX_ENTRIES = 200;

interface TaskCardExpandedState {
  expanded: Record<string, boolean>;
  toggle(delegationId: string): void;
}

function withEntry(expanded: Record<string, boolean>, delegationId: string, value: boolean): Record<string, boolean> {
  const entries = Object.entries(expanded).filter(([id]) => id !== delegationId);
  entries.push([delegationId, value]);
  while (entries.length > TASK_CARD_EXPANDED_MAX_ENTRIES) entries.shift();
  return Object.fromEntries(entries);
}

export const useTaskCardExpanded = create<TaskCardExpandedState>()(
  persist(
    (set) => ({
      expanded: {},
      toggle: (delegationId) => set((state) => ({ expanded: withEntry(state.expanded, delegationId, !(state.expanded[delegationId] ?? false)) })),
    }),
    { name: 'cpm-admin.task-card-expanded' },
  ),
);

/** 某个任务卡当前是否展开（没点过按折叠算）。 */
export function useTaskCardIsExpanded(delegationId: string): boolean {
  return useTaskCardExpanded((state) => state.expanded[delegationId] ?? false);
}
