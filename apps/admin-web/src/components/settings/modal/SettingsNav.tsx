/**
 * 设置弹窗左栏：标题「设置」+ 快捷键提示（Mac ⌘ , / 其它 Ctrl ,）+ 全局搜索框（search 槽，SettingsModalBody 传 SettingsSearchInput）+ 9 个分组（图标 + 标签）+ 底部版本号小字。
 * 选中态沿用 .cpm-settings-nav-on / 非选中 .cpm-settings-nav-item（glass.css / glass-a2.css / palettes.css 已给玻璃与配色样式），
 * 标准档的选中底色在 settings-modal.css。纯 props 组件，单测静态渲染。
 */
import type { ReactNode } from 'react';
import { primaryModifierLabel } from '../../../desktop/platform';
import { useMessages } from '../../../i18n/messages';
import type { SettingsSection, SettingsSectionKey } from '../settingsSections';
import { sectionIcon } from './settingsIcons';

export interface SettingsNavProps {
  sections: readonly Pick<SettingsSection, 'key' | 'label'>[];
  activeKey: SettingsSectionKey;
  onSelect: (key: SettingsSectionKey) => void;
  /** 底部小字（应用版本号；没有就不出）。 */
  version?: string;
  /** 标题下方的全局搜索框。 */
  search?: ReactNode;
  /** 正在搜索：分组都不标选中（中栏是搜索结果，不是哪个分组）。 */
  searching?: boolean;
  /** 快捷键提示显示 ⌘ 还是 Ctrl（缺省按浏览器所在机器判，见 desktop/platform.isMacClient；单测注入）。 */
  macClient?: boolean;
}

export function SettingsNav({ sections, activeKey, onSelect, version, search, searching = false, macClient }: SettingsNavProps) {
  const m = useMessages();
  return (
    <nav className="cpm-settings-modal-nav" aria-label={m.settings.page.navLabel}>
      <div className="cpm-settings-modal-nav-title">
        <span>{m.settings.page.title}</span>
        <kbd className="cpm-settings-modal-shortcut" aria-hidden>{m.settings.modal.shortcut(primaryModifierLabel(macClient))}</kbd>
      </div>
      {search}
      {sections.map((section) => {
        const on = !searching && section.key === activeKey;
        const go = (): void => onSelect(section.key);
        return (
          <a
            key={section.key}
            role="button"
            tabIndex={0}
            aria-current={on ? 'page' : undefined}
            data-section={section.key}
            className={`cpm-settings-modal-nav-item ${on ? 'cpm-settings-nav-on' : 'cpm-settings-nav-item'}`}
            onClick={go}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                go();
              }
            }}
          >
            <span className="cpm-settings-modal-nav-icon" aria-hidden>{sectionIcon(section.key)}</span>
            <span className="cpm-settings-modal-nav-label">{section.label}</span>
          </a>
        );
      })}
      {version !== undefined && version !== '' && <div className="cpm-settings-modal-nav-foot">{m.settings.modal.version(version)}</div>}
    </nav>
  );
}
