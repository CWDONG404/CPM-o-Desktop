/**
 * 下一个新会话归入的分组（session.start.groupId）：侧栏分组上点「新会话」写入该分组、侧栏顶部「新会话」写回默认分组，
 * 开始页的分组选择读写它，开始页 connect 时带上。只在内存里（不持久化）：重开应用 / 桌宠起的会话都进默认分组。
 * 分组被删掉时由删除方调 reset（服务端对不存在的分组也会回落默认分组）。
 */
import { create } from 'zustand';
import { DEFAULT_SESSION_GROUP_ID } from '../api/sessions';

interface NewSessionGroupState {
  groupId: string;
  setGroupId(groupId: string): void;
  /** 当前选的正是 groupId（或不传 = 无条件）时回默认分组。 */
  reset(groupId?: string): void;
}

export const useNewSessionGroup = create<NewSessionGroupState>()((set, get) => ({
  groupId: DEFAULT_SESSION_GROUP_ID,
  setGroupId: (groupId) => set({ groupId }),
  reset: (groupId) => {
    if (groupId === undefined || get().groupId === groupId) set({ groupId: DEFAULT_SESSION_GROUP_ID });
  },
}));
