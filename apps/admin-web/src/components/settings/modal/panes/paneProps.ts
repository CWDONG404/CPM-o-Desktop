/** 各分组内容面共用的 props（SettingsModalBody 按分组 key 分派）。 */
import type { SettingsAnchor, SettingsSection } from '../../settingsSections';
import type { SettingsFocus } from '../NamespaceGroupPane';

export interface PaneProps {
  /** 当前分组（含注册表里实际存在的 namespace 列表）。 */
  section: SettingsSection;
  /** 全部分组（任务面要知道 brain 是否在注册表里）。 */
  sections: readonly SettingsSection[];
  /** 深链定位到的字段（落在本分组的紧凑行里时才有）。 */
  focus?: SettingsFocus;
  /** 深链别名要滚到的块。 */
  anchor?: SettingsAnchor;
}
