/** 设置主弹窗（AppShell 挂一次）；分组模型在 ../settingsSections，开关与落点在 store/settingsModal，解释面板内容在 store/settingsHelp。 */
export { SettingsModal, closesSettingsModal, isSettingsShortcut, SETTINGS_MODAL_WIDTH } from './SettingsModal';
export { SettingsNav, type SettingsNavProps } from './SettingsNav';
export { SettingsHelpPanel, type HelpPanelMode } from './SettingsHelpPanel';
export { useSectionHelpFallback } from './useSectionHelp';
export { NamespaceGroupPane, groupHelpText, type NamespaceGroupDef, type SettingsFocus } from './NamespaceGroupPane';
export { PaneBlock } from './PaneBlock';
export { SETTINGS_SECTION_ICONS, DIAG_PAGE_ICONS, sectionIcon, diagPageIcon } from './settingsIcons';
