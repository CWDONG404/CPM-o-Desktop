/**
 * 开始页「会话选项」里的「音色」下拉（StartOptionsPanel 网格的一行，排在「语种」之后）：写的是全局设置 o5-adapter.voice
 * （等于改 设置 › 音色；选项与禁用口径见 startVoice.ts）。下拉底部「管理音色…」打开设置的「音色」分组（VOICE_SETTINGS_PATH）。
 * 协议不是 semantic-v4 / 配置文件锁定时整个下拉禁用，悬停说明原因（禁用的 Select 不发鼠标事件，Tooltip 挂外层 span）。
 * 走查定位：.cpm-start-voice（下拉）、「管理音色…」data-action="manage-voices"。
 */
import { useState, type CSSProperties } from 'react';
import { SettingOutlined } from '@ant-design/icons';
import { Button, Select, Tooltip } from 'antd';
import { useVoiceSelection } from '../../hooks/useVoices';
import type { Messages } from '../../i18n/messages';
import { openSettings } from '../../store/settingsModal';
import { BORDER_SUBTLE } from '../../theme/tokens';
import { VOICE_SETTINGS_PATH } from '../../utils/voiceLibrary';
import { startVoiceModel } from './startVoice';

/**
 * 「管理音色…」：先收起下拉、再开设置的「音色」分组。antd Select 的 popupRender 里点按钮不会自己收起，
 * 不先收的话下拉浮层会一直盖在设置弹窗上面（10-18 走查发现）。
 */
export function openVoiceManager(closeDropdown: () => void, open: (target: string) => void = openSettings): void {
  closeDropdown();
  open(VOICE_SETTINGS_PATH);
}

export interface StartVoiceSelectProps {
  words: Messages['voices'];
  style?: CSSProperties;
}

export function StartVoiceSelect({ words, style }: StartVoiceSelectProps) {
  const selection = useVoiceSelection();
  const model = startVoiceModel({ setting: selection.setting, voices: selection.voices, unavailable: selection.unavailable, dialect: selection.dialect, refAudioLang: selection.refAudioLang }, words);
  const disabled = model.disabledReason !== undefined;
  // 受控展开：点「管理音色…」先收起下拉再开设置——不收的话下拉浮层会留在设置弹窗上面
  const [open, setOpen] = useState(false);
  const select = (
    <Select<string>
      className="cpm-start-voice"
      value={model.value}
      style={style}
      disabled={disabled}
      loading={selection.saving}
      options={model.options}
      popupMatchSelectWidth={false}
      open={open && !disabled}
      onOpenChange={setOpen}
      aria-label={words.start.label}
      onChange={(next) => next !== model.value && selection.select(next)}
      popupRender={(menu) => (
        <div>
          {menu}
          <div style={{ padding: 4, borderTop: `1px solid ${BORDER_SUBTLE}` }}>
            <Button type="text" size="small" block icon={<SettingOutlined />} data-action="manage-voices" style={{ textAlign: 'left' }} onClick={() => openVoiceManager(() => setOpen(false))}
            >
              {words.start.manage}
            </Button>
          </div>
        </div>
      )}
    />
  );
  if (!disabled) return select;
  return (
    <Tooltip title={model.disabledReason} placement="right">
      <span className="cpm-start-voice-blocked" style={{ display: 'inline-block', width: '100%', maxWidth: style?.maxWidth }}>
        {select}
      </span>
    </Tooltip>
  );
}
