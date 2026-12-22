/**
 * 对话流过程组的展开态（zustand + localStorage 持久化，key 带组 id）：沿用 store/taskCardExpanded.ts 的模式——
 * Record + FIFO 上限 200 + persist。区别在**缺省值是自动的**：没点过的组按 `live && isTail` 算
 * （只有流尾、仍在进行中的组自动展开；对话继续后压成一行；落终态后折叠），点过头部才写入显式值，
 * 之后刷新也按点过的来。思考组 id 依赖 think id（会话内自增），刷新回灌后 id 重排是预期——自动模式不依赖它。
 */
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** 最多记住几个过程组的展开态；超限按写入顺序淘汰最旧的一条。 */
export const PROCESS_GROUP_EXPANDED_MAX_ENTRIES = 200;

interface ProcessGroupExpandedState {
  expanded: Record<string, boolean>;
  /** 写入显式值（点头部切换：传入切换后的值）。 */
  set(groupId: string, value: boolean): void;
}

function withEntry(expanded: Record<string, boolean>, groupId: string, value: boolean): Record<string, boolean> {
  const entries = Object.entries(expanded).filter(([id]) => id !== groupId);
  entries.push([groupId, value]);
  while (entries.length > PROCESS_GROUP_EXPANDED_MAX_ENTRIES) entries.shift();
  return Object.fromEntries(entries);
}

export const useProcessGroupExpanded = create<ProcessGroupExpandedState>()(
  persist(
    (set) => ({
      expanded: {},
      set: (groupId, value) => set((state) => ({ expanded: withEntry(state.expanded, groupId, value) })),
    }),
    // 显式指到 window.localStorage：桌面壳 / 浏览器里与缺省等价；没有 window 的环境（静态渲染测试）persist 静默跳过
    { name: 'cpm-admin.process-group-expanded', storage: createJSONStorage(() => window.localStorage) },
  ),
);

/** 缺省 = 自动：只有流尾的进行中组展开；显式值（点过头部）优先。 */
export function effectiveExpanded(explicit: boolean | undefined, live: boolean, isTail: boolean): boolean {
  return explicit ?? (live && isTail);
}

/** 某个过程组当前是否展开（显式值优先，否则按 live && isTail 自动）。 */
export function useProcessGroupIsExpanded(groupId: string, live: boolean, isTail: boolean): boolean {
  const explicit = useProcessGroupExpanded((state) => state.expanded[groupId]);
  return effectiveExpanded(explicit, live, isTail);
}
