/**
 * 开始页「会话选项」里的「语种」下拉（StartOptionsPanel 网格的一行）：偏好存 store/sessionPrefs.promptLanguage（localStorage
 * `cpm-admin.session-prefs`），开始会话时随 session.start.locale 发出（store/interactionSession 现取）。选项见 startLanguage.ts。
 * 悬停提示：这次会话的系统提示词用哪种语言；各语种的提示词在 设置 › 系统提示词 里改。
 */
import type { CSSProperties } from 'react';
import { Select, Tooltip } from 'antd';
import { usePromptLanguages } from '../../hooks/usePromptLanguages';
import { useLocale } from '../../i18n/locale';
import type { Messages } from '../../i18n/messages';
import type { PromptLanguagePref } from '../../utils/promptLanguages';
import { startLanguageModel } from './startLanguage';

export interface StartLanguageSelectProps {
  words: Messages['start']['options'];
  value: PromptLanguagePref;
  onChange(next: PromptLanguagePref): void;
  style?: CSSProperties;
}

export function StartLanguageSelect({ words, value, onChange, style }: StartLanguageSelectProps) {
  const uiLocale = useLocale();
  const { languages, known, isLoading } = usePromptLanguages();
  const model = startLanguageModel(value, uiLocale, languages, known, words);
  return (
    <Tooltip title={words.promptLanguageHint} placement="right" mouseEnterDelay={0.6}>
      <Select<string>
        className="cpm-start-language"
        value={model.value}
        style={style}
        loading={isLoading}
        options={model.options}
        popupMatchSelectWidth={false}
        onChange={(next) => onChange(next)}
        aria-label={words.promptLanguage}
      />
    </Tooltip>
  );
}
