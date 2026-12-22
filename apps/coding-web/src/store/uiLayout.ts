/**
 * 界面布局 store（zustand + localStorage 持久化）：所有可拖拽边界的尺寸与位置一处存放——
 * 侧栏宽、对话页右栏宽、底部时间轴高、视频小窗位置/尺寸、会话舱位置/宽；另记侧栏会话分组的折叠状态、
 * 视频画面的两个视图位（放大演示态 videoPresenting、摄像头镜像 cameraMirrored）。
 * 边界拖拽本身由 hooks/useDragResize 实现；本 store 只存"用户调过的值"。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface Point {
  x: number;
  y: number;
}
export interface Size {
  width: number;
  height: number;
}

export const SIDEBAR_WIDTH = { min: 180, max: 400, initial: 248 } as const;
export const ASIDE_WIDTH = { min: 280, max: 560, initial: 384 } as const;
export const TIMELINE_HEIGHT = { min: 110, max: 360, initial: 150 } as const;
export const VIDEO_WINDOW = { minWidth: 160, maxWidth: 640, initial: { width: 224, height: 126 } } as const;
export const DOCK_WIDTH = { min: 260, max: 460, initial: 316 } as const;
export const CODING_DRAWER_WIDTH = { min: 340, max: 860, initial: 460 } as const;

export interface UiLayoutState {
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  /** 侧栏会话列表里折叠起来的分组 id（默认分组 id 为 'default'）；不在里面 = 展开。 */
  sidebarCollapsedGroups: string[];
  asideWidth: number;
  asideCollapsed: boolean;
  /** 底部时间轴区高度（五轨展开时生效；单行折叠态固定小高度）。 */
  timelineHeight: number;
  timelineExpanded: boolean;
  /** 视频小窗（相对主区右上角的偏移；null=默认位）。 */
  videoWindowPos: Point | null;
  videoWindowWidth: number;
  /**
   * 放大演示态：画面铺满对话区 + 右栏（左侧会话列表照常）。会话内的临时状态，
   * 不落盘（刷新后回到小窗），退出条件见 store/videoPresent。
   */
  videoPresenting: boolean;
  /**
   * 放大演示已经进到「整窗原生全屏」（桌面客户端：独占一个 Space）：true 时三面界面壳全收起来
   * （左侧会话列表、对话页头部与右栏），窗口里只剩画面 + 黑边。
   * 只由壳报回来的真实全屏状态驱动（components/chat/VideoPresentOverlay 对账），浏览器里恒为 false = 退回页内演示层。
   */
  videoPresentFullscreen: boolean;
  /** 摄像头画面左右镜像（符合自拍直觉，缺省开）：小窗与放大演示共用一份，翻过就记住。 */
  cameraMirrored: boolean;
  /** 会话舱（相对视口右下角的偏移；null=默认位）。 */
  dockPos: Point | null;
  dockWidth: number;
  /** Coding 前台右侧会话抽屉宽。 */
  codingDrawerWidth: number;
  /** 侧栏左栏显示什么：coding = agent 会话（缺省）；voice = 语音会话记录（「更多」菜单进入，不落盘）。 */
  sidebarView: 'coding' | 'voice';
  /** agent 会话列表里展开「已关闭」组。 */
  codingShowClosed: boolean;
  /** 左栏收起的工作区组（组键）。 */
  codingCollapsedWorkspaces: string[];
  /** 会话下 Agent 会话子行的展开状态（用户点过才记；没记 = 有 2 个以上 Agent 会话就展开）。 */
  codingAgentRows: Record<string, boolean>;
  /** 对话页右栏链路提示行：对哪个会话（sessionId / startedAt）点过「本次不再提示」（下次会话再出；不持久化到磁盘）。 */
  linkNoticeDismissedFor: string | number | null;
  set<K extends keyof UiLayoutValues>(key: K, value: UiLayoutValues[K]): void;
  reset(): void;
}

export type UiLayoutValues = Omit<UiLayoutState, 'set' | 'reset'>;

const DEFAULTS: UiLayoutValues = {
  sidebarWidth: SIDEBAR_WIDTH.initial,
  sidebarCollapsed: false,
  sidebarCollapsedGroups: [],
  asideWidth: ASIDE_WIDTH.initial,
  asideCollapsed: false,
  timelineHeight: TIMELINE_HEIGHT.initial,
  timelineExpanded: false,
  videoWindowPos: null,
  videoWindowWidth: VIDEO_WINDOW.initial.width,
  videoPresenting: false,
  videoPresentFullscreen: false,
  cameraMirrored: true,
  dockPos: null,
  dockWidth: DOCK_WIDTH.initial,
  codingDrawerWidth: CODING_DRAWER_WIDTH.initial,
  sidebarView: 'coding',
  codingShowClosed: false,
  codingCollapsedWorkspaces: [],
  codingAgentRows: {},
  linkNoticeDismissedFor: null,
};

export const useUiLayout = create<UiLayoutState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      set: (key, value) => set({ [key]: value } as Partial<UiLayoutValues>),
      reset: () => set(DEFAULTS),
    }),
    { name: 'cpm-admin.ui-layout', partialize: (state) => ({ ...state, sidebarView: 'coding' as const, linkNoticeDismissedFor: null, videoPresenting: false, videoPresentFullscreen: false }) },
  ),
);

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__cpmUiLayout = useUiLayout;
}
