/**
 * 设置行 + 紧凑配置行 + 二级「高级设置」弹窗（设置主弹窗与「模型与端点」组按此 import；签名是契约，改动需双方同步）。
 *
 * - SettingRow：唯一的行形态（名称在前 · 控件在后右对齐 · 说明只在悬停 / 聚焦时发布到右侧解释面板 useSettingsHelp）；
 * - CompactNamespaceRows：某配置面的字段按 SettingRow 渲染成一列行（改完即存）；
 * - AdvancedSettingsLink：「高级设置（N）›」文本按钮，点开二级弹窗；
 * - AdvancedSettingsHost：挂一次（主弹窗 body 内），渲染二级弹窗；
 * - useAdvancedSettings / advancedFieldCount：store 与计数纯函数；compactRowsOf / controlKindOf：行模型纯函数；
 * - COMPACT_THEME_STYLE：compact.css 取色用的 CSS 变量（容器上设一次）；useFocusFlash：focusField 滚动高亮。
 */
export type { CompactTier } from '../../../store/advancedSettings';
export type { SettingRowProps, SettingRowStatus } from './SettingRow';
export { SettingRow, helpEntryOf, helpTitleOf } from './SettingRow';
export type { SettingsHelpEntry, SettingsHelpState } from '../../../store/settingsHelp';
export { useSettingsHelp, shownHelpEntry, publishHelp, clearHelp } from '../../../store/settingsHelp';
export type { CompactNamespaceRowsProps } from './CompactNamespaceRows';
export { CompactNamespaceRows, COMPACT_THEME_STYLE } from './CompactNamespaceRows';
export type { AdvancedSettingsLinkProps } from './AdvancedSettingsLink';
export { AdvancedSettingsLink } from './AdvancedSettingsLink';
export { AdvancedSettingsHost } from './AdvancedSettingsModal';
export { useAdvancedSettings, advancedFieldCount } from '../../../store/advancedSettings';
export { compactRowsOf, compactRowCount, controlKindOf, type CompactRow } from './compactModel';
export { useFocusFlash, rowSelector } from './useFocusFlash';
