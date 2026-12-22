/**
 * 设置的侧边「解释面板」（主弹窗右栏、二级「高级设置」弹窗右栏共用这一个组件——说明文字只在这里出现）：只订阅 useSettingsHelp——
 * - 有悬停 / 聚焦条目（entry）显示它：标题 + 说明正文（保留换行）+ meta 列表（键 / 默认值 / 来源 / 档位…）；
 * - 没有时显示兜底：主弹窗用 store 的 fallback（当前分组的标题 + 描述，由各 pane setFallback），二级弹窗传 fallback prop（配置面标题 + 说明）；
 * - 都没有时一句「把鼠标移到或点进任一配置项…」。
 * 固定宽度、撑满所在栏的高度，内容过长在面板内部滚动——说明长短只改面板里的字，不改任何一层弹窗的尺寸。文案在 settings.help.*。纯展示，单测静态渲染。
 */
import { useMessages } from '../../../i18n/messages';
import { useSettingsHelp, shownHelpEntry, type SettingsHelpEntry } from '../../../store/settingsHelp';

export type HelpPanelMode = 'entry' | 'fallback' | 'idle';

export interface SettingsHelpPanelProps {
  /** 给了就替代 store 里的分组兜底（二级弹窗：配置面标题 + 说明）；null = 没有兜底。 */
  fallback?: SettingsHelpEntry | null;
  className?: string;
}

export function SettingsHelpPanel({ fallback: fallbackOverride, className }: SettingsHelpPanelProps = {}) {
  const m = useMessages();
  const t = m.settings.help;
  const entry = useSettingsHelp((state) => state.entry);
  const storeFallback = useSettingsHelp((state) => state.fallback);
  const fallback = fallbackOverride !== undefined ? fallbackOverride : storeFallback;
  const shown = shownHelpEntry({ entry, fallback });
  const mode: HelpPanelMode = entry !== null ? 'entry' : fallback !== null ? 'fallback' : 'idle';
  return (
    <aside className={className !== undefined ? `cpm-settings-help ${className}` : 'cpm-settings-help'} data-mode={mode} aria-label={t.title} aria-live="polite">
      <div className="cpm-settings-help-kicker">{t.title}</div>
      {shown === null ? (
        <p className="cpm-settings-help-idle">{t.hoverHint}</p>
      ) : (
        <>
          <h3 className="cpm-settings-help-title">{shown.title}</h3>
          <p className="cpm-settings-help-text">{shown.text !== undefined && shown.text !== '' ? shown.text : mode === 'fallback' ? t.noModuleDescription : t.noFieldDescription}</p>
          {shown.meta !== undefined && shown.meta.length > 0 && (
            <dl className="cpm-settings-help-meta">
              {shown.meta.map((item) => (
                <div key={item.label} className="cpm-settings-help-meta-row">
                  <dt>{item.label}</dt>
                  <dd title={item.value}>{item.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </>
      )}
    </aside>
  );
}
