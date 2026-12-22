/**
 * 设置 › 外观 › 语言：显示语言一行（名称在前、下拉在后；同引导页右上角的 LocaleSwitcher：「跟随系统（当前解析结果）」+ 六种语言，切换即生效）。
 * 名称旁一句当前实际生效的语言（跟随系统时注明）；长说明（common.language.hint + special.language.description）进右侧解释面板。
 * 偏好 / 解析 / 持久化全部在 i18n/locale.ts，本面板只做展示与写入。
 */
import { LocaleSwitcher } from '../../i18n/LocaleSwitcher';
import { LOCALE_META, useLocaleStore } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { SettingRow } from './compact/SettingRow';

/** 行的 data-key（深链 / 测试用）。 */
export const LANGUAGE_ROW_KEY = 'locale';

export function LanguagePanel() {
  const m = useMessages();
  const preference = useLocaleStore((state) => state.preference);
  const locale = useLocaleStore((state) => state.locale);
  const effectiveNative = LOCALE_META[locale].native;
  const effective = preference === 'auto' ? m.settings.language.effectiveAuto(effectiveNative) : m.settings.language.effective(effectiveNative);
  return (
    <div className="cpm-cfg-rows cpm-settings-language">
      <SettingRow
        data-key={LANGUAGE_ROW_KEY}
        label={m.common.language.label}
        helpTitle={m.common.language.label}
        help={`${m.common.language.hint}\n\n${m.settings.special.language.description}`}
        meta={<span className="cpm-settings-language-effective">{effective}</span>}
        control={<LocaleSwitcher size="small" style={{ width: 180 }} />}
      />
    </div>
  );
}
