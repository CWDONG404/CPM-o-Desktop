/**
 * 弹窗里一组内容的「块」：小标题（14px/600）+ 锚点（data-anchor，深链别名 ?g=language / ?g=advanced 滚到这里）。
 * 一句说明不再写在标题下：悬停 / 聚焦标题行时发布到右侧解释面板（title + description）。
 * 外观组两块、开发者组三块、数据与隐私组两块都用它；块与块之间由 .cpm-settings-modal-pane 的 gap 隔开。
 */
import type { ReactNode } from 'react';
import { useSettingsHelp } from '../../../store/settingsHelp';
import type { SettingsAnchor } from '../settingsSections';

export interface PaneBlockProps {
  anchor: SettingsAnchor;
  title?: string;
  /** 块说明（进解释面板）。 */
  description?: string;
  children: ReactNode;
}

export function PaneBlock({ anchor, title, description, children }: PaneBlockProps) {
  const publish = useSettingsHelp((state) => state.publish);
  const clear = useSettingsHelp((state) => state.clear);
  const hasHelp = title !== undefined && description !== undefined && description !== '';
  const show = (): void => {
    if (hasHelp) publish({ title: title!, text: description });
  };
  const hide = (): void => {
    if (hasHelp) clear();
  };
  return (
    <section className="cpm-settings-block" data-anchor={anchor}>
      {title !== undefined && (
        <header className="cpm-settings-block-head" onMouseEnter={show} onMouseLeave={hide} onFocusCapture={show} onBlurCapture={hide}>
          <h3 className="cpm-settings-block-title">{title}</h3>
        </header>
      )}
      {children}
    </section>
  );
}
