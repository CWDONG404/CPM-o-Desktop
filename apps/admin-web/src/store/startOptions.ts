/**
 * 开始页「会话选项」面板的展开态（zustand + localStorage 持久化）：默认收起——首屏只留问候、开始按钮和一行会话摘要，
 * 点摘要末尾的「会话选项」才展开通道 / 记忆空间 / 权限 / 两个勾选；展开过就记住，下次回到开始页照旧展开。
 * 选项本身的值在 store/sessionPrefs（新会话偏好），这里只存面板开没开。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface StartOptionsState {
  open: boolean;
  setOpen(open: boolean): void;
}

export const useStartOptions = create<StartOptionsState>()(
  persist(
    (set) => ({
      open: false,
      setOpen: (open) => set({ open }),
    }),
    { name: 'cpm-admin.start-options', partialize: (state) => ({ open: state.open }) },
  ),
);
