/**
 * 就绪中心（评审 X1「全局只留一个状态入口，点开看清单并可一键修复；引导、设置、首页都读同一份数据」）的开关（zustand，不持久化）。
 * 入口：侧栏底部状态点（展开 / 收起两态）、设置「模型与端点」顶部的就绪清单一行、设置「开发者」组的就绪体检指引行。
 * 抽屉本体（components/readiness/ReadinessDrawer）挂在侧栏里一次，读这里的 open。
 */
import { create } from 'zustand';

interface ReadinessState {
  open: boolean;
  openReadiness(): void;
  closeReadiness(): void;
}

export const useReadiness = create<ReadinessState>((set) => ({
  open: false,
  openReadiness: () => set({ open: true }),
  closeReadiness: () => set({ open: false }),
}));

export const openReadiness = (): void => useReadiness.getState().openReadiness();
export const closeReadiness = (): void => useReadiness.getState().closeReadiness();
