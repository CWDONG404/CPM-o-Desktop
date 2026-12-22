/**
 * 设置主弹窗的开关与落点（zustand，不持久化）：侧栏「设置」、Cmd/Ctrl + ,、/settings?… 深链（pages/SettingsDeepLink）都经 openSettings 打开。
 *
 * - target 存的是**未解析**的深链参数（SettingsQuery：g / ns / field / extra）：解析成分组需要配置注册表（catchAll 现算），
 *   由弹窗体（SettingsModalBody）用 resolveSettingsTarget 完成；弹窗内点左栏换组 = selectSection 把 target 换成 { group }。
 * - 关闭时清掉 field（下次从侧栏打开不再重新滚动 / 高亮），分组与 ns 保留（再打开回到上次的组）；二级「高级设置」弹窗一并关掉。
 * - extra 里的一次性参数（?update=1 让关于页自动下载）由消费方用完后 consumeExtra 摘掉，免得重复触发。
 */
import { create } from 'zustand';
import { parseSettingsQuery, type SettingsQuery, type SettingsSectionKey } from '../components/settings/settingsSections';
import { useAdvancedSettings } from './advancedSettings';

export interface SettingsModalState {
  open: boolean;
  target: SettingsQuery | null;
  /** 第几次 openSettings（每次调用自增）：弹窗体据此只对一次深链执行一次定位动作（开二级弹窗 / 滚到卡），关了再从侧栏打开不重复。 */
  serial: number;
  /** 打开（或已开着时重新定位）：query 可以是 '?ns=brain&field=maxRounds' / 'g=about' / 对象；不给则回到上次的分组。 */
  openSettings(query?: string | SettingsQuery): void;
  /** 左栏换组（丢掉上一次深链的 ns / field / extra）。 */
  selectSection(key: SettingsSectionKey): void;
  /** 深链字段已定位完（或表单保存成功）：清掉 field，免得重挂时再滚动高亮一次。 */
  clearField(): void;
  /** 一次性参数用完即摘。 */
  consumeExtra(key: string): void;
  closeSettings(): void;
}

function normalize(query: string | SettingsQuery | undefined): SettingsQuery | undefined {
  if (query === undefined) return undefined;
  return typeof query === 'string' ? parseSettingsQuery(query) : query;
}

export const useSettingsModal = create<SettingsModalState>()((set, get) => ({
  open: false,
  target: null,
  serial: 0,
  openSettings: (query) => {
    const next = normalize(query);
    set({ open: true, target: next ?? get().target, serial: get().serial + 1 });
  },
  selectSection: (key) => set({ target: { group: key } }),
  clearField: () => {
    const target = get().target;
    if (target === null || target.field === undefined || target.field === null) return;
    const { field: _field, ...rest } = target;
    set({ target: rest });
  },
  consumeExtra: (key) => {
    const target = get().target;
    if (target === null || target.extra?.[key] === undefined) return;
    const { extra: previous, ...rest } = target;
    const { [key]: _value, ...remaining } = previous;
    set({ target: { ...rest, ...(Object.keys(remaining).length > 0 ? { extra: remaining } : {}) } });
  },
  closeSettings: () => {
    useAdvancedSettings.getState().close();
    const target = get().target;
    if (target === null || target.field === undefined || target.field === null) {
      set({ open: false });
      return;
    }
    const { field: _field, ...rest } = target;
    set({ open: false, target: rest });
  },
}));

/** 组件外（键盘快捷键 / 路由）直接用的便捷入口。 */
export const openSettings = (query?: string | SettingsQuery): void => useSettingsModal.getState().openSettings(query);
export const closeSettings = (): void => useSettingsModal.getState().closeSettings();

if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__cpmSettingsModal = useSettingsModal;
}
