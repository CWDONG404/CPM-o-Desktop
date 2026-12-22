/**
 * 二级「高级设置」弹窗的目标（zustand，不持久化）：设置主弹窗里任何一处「高级设置（N）›」/「配置 ›」文本按钮
 * 调 open(namespace, …) 把目标写进来，AdvancedSettingsHost（挂一次）据此渲染 antd Modal；关闭即 close()。
 *
 * - CompactTier 在这里定义（compact/index.ts 再导出），避免 compact 组件与 store 互相 import 成环；
 * - advancedFieldCount：某配置面在二级弹窗（tier=advanced）里会显示的字段数——高级档 + 锁定档，扣掉 exclude（卡上已露出的）
 *   与 promptFields.rowHiddenFieldsOf(ns)（归「能力」页管的工具开关 + 归「系统提示词」组的提示词字段），并按 visibleWhen 用当前值判显隐；
 *   口径与 compact/compactModel.compactRowsOf 完全一致（同一套纯函数），按钮上的 N 永远等于点开后看到的行数。
 */
import { create } from 'zustand';
import type { ConfigNamespaceDescriptor } from '../types/api';
import { rowHiddenFieldsOf } from '../components/settings/promptFields';
import { compactRowsOf } from '../components/settings/compact/compactModel';

/** 紧凑行的档位选择：common=常用档；advanced=高级档（+锁定档）；all=常用+高级（+锁定档）。 */
export type CompactTier = 'common' | 'advanced' | 'all';

export interface AdvancedSettingsTarget {
  namespace: string;
  tier: CompactTier;
  /** 打开后滚到并高亮的字段。 */
  focusField?: string;
  /** 不在弹窗里重复显示的字段（调用方卡片上已有的必填项）。 */
  exclude?: readonly string[];
}

export interface AdvancedSettingsState {
  target: AdvancedSettingsTarget | null;
  open(namespace: string, opts?: { tier?: CompactTier; focusField?: string; exclude?: readonly string[] }): void;
  close(): void;
}

/** open 不给 tier 时的默认档位（「高级设置」按钮的语义）。 */
export const DEFAULT_ADVANCED_TIER: CompactTier = 'advanced';

export const useAdvancedSettings = create<AdvancedSettingsState>()((set) => ({
  target: null,
  open: (namespace, opts) =>
    set({
      target: {
        namespace,
        tier: opts?.tier ?? DEFAULT_ADVANCED_TIER,
        ...(opts?.focusField !== undefined ? { focusField: opts.focusField } : {}),
        ...(opts?.exclude !== undefined ? { exclude: opts.exclude } : {}),
      },
    }),
  close: () => set({ target: null }),
}));

/** 可见的高级档 + 锁定档字段数（扣掉 exclude 与 promptFields.rowHiddenFieldsOf(ns)）。descriptor 没到时 0。 */
export function advancedFieldCount(descriptor: ConfigNamespaceDescriptor | undefined, opts?: { exclude?: readonly string[]; hidden?: readonly string[] }): number {
  if (descriptor === undefined) return 0;
  return compactRowsOf(descriptor, {
    tier: 'advanced',
    showLocked: true,
    ...(opts?.exclude !== undefined ? { exclude: opts.exclude } : {}),
    hidden: opts?.hidden ?? rowHiddenFieldsOf(descriptor.namespace),
  }).length;
}
