/**
 * 设置弹窗右侧「解释面板」的内容源（zustand，不持久化）。
 *
 * 用户反馈 10-10：「解释部分太长了，还是利用右侧一个解释面板」——行里不再渲染说明文字，
 * 任何一行（SettingRow / CompactFieldRow / 模型卡字段）在鼠标悬停或键盘聚焦时 publish 一条 {title, text, meta}，
 * 离开 / 失焦时 clear；右侧 SettingsHelpPanel 只订阅这里：
 * - entry：正在悬停 / 聚焦的条目（优先显示）；
 * - fallback：没有悬停时显示的内容——当前分组的标题 + 描述（各 pane 挂载时 setFallback、卸载时清）；
 *   二级「高级设置」弹窗右栏是同一个 SettingsHelpPanel，读同一个 entry，兜底换成配置面说明（prop 传入，不写这里）。
 * 两者都为空时面板显示一句「悬停任一项查看说明」（文案在 settings.help.hoverHint）。
 *
 * 签名是与「模型与端点」组（components/settings/models）的契约，改动需双方同步。
 */
import { create } from 'zustand';

export interface SettingsHelpEntry {
  title: string;
  text?: string;
  /** 键 / 默认值 / 来源 / 档位等小条目，面板里按「标签：值」列表显示。 */
  meta?: ReadonlyArray<{ label: string; value: string }>;
}

export interface SettingsHelpState {
  /** 悬停 / 聚焦中的条目。 */
  entry: SettingsHelpEntry | null;
  /** 没有悬停时显示（当前分组的标题 + 描述），由各 pane setFallback。 */
  fallback: SettingsHelpEntry | null;
  publish(entry: SettingsHelpEntry): void;
  clear(): void;
  setFallback(entry: SettingsHelpEntry | null): void;
}

export const useSettingsHelp = create<SettingsHelpState>()((set) => ({
  entry: null,
  fallback: null,
  publish: (entry) => set({ entry }),
  clear: () => set({ entry: null }),
  setFallback: (fallback) => set({ fallback }),
}));

/** 面板实际显示的条目：悬停条目优先，其次分组兜底；都没有为 null。 */
export function shownHelpEntry(state: Pick<SettingsHelpState, 'entry' | 'fallback'>): SettingsHelpEntry | null {
  return state.entry ?? state.fallback;
}

/** 组件外（单测 / 非 React 代码）直接用的便捷入口。 */
export const publishHelp = (entry: SettingsHelpEntry): void => useSettingsHelp.getState().publish(entry);
export const clearHelp = (): void => useSettingsHelp.getState().clear();
