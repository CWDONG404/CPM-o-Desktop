/**
 * 语音栏（会话进行中贴在语音区底部）：音量表 + 静音 + 音频设备 + 画面（摄像头 / 屏幕共享给 MiniCPM-o 5.5 看）+ 打断 + 文字输入 + 结束会话。
 * 模型侧还没就绪（排队 / 建会话）时除「结束会话」外全禁——这期间说话模型听不到。
 * 没有时间轴。
 */
import { useState } from 'react';
import { AudioMutedOutlined, AudioOutlined, CloseOutlined, SendOutlined, StopOutlined } from '@ant-design/icons';
import { Button, Input, Tooltip } from 'antd';
import { useInteractionSessionStore } from '../store/interactionSession';
import { voiceControlsReady } from '../store/voiceLink';
import { VuMeter } from './VuMeter';
import { AudioDeviceButton } from './audio/AudioDeviceButton';
import { VisionButton } from './coding/VisionButton';
import { useMessages } from '../i18n/messages';
import { ACCENT, TEXT_SECONDARY } from '../theme/tokens';

export function VoiceBar({ onEndSession, textChannel }: { onEndSession(): void; textChannel: boolean }) {
  const t = useMessages().coding.voiceBar;
  const status = useInteractionSessionStore((state) => state.status);
  const inputPaused = useInteractionSessionStore((state) => state.session?.switching === true || state.session?.active === false);
  const backendPhase = useInteractionSessionStore((state) => state.session?.backendPhase);
  const muted = useInteractionSessionStore((state) => state.muted);
  const micLevel = useInteractionSessionStore((state) => state.micLevel);
  const setMuted = useInteractionSessionStore((state) => state.setMuted);
  const interrupt = useInteractionSessionStore((state) => state.interrupt);
  const sendText = useInteractionSessionStore((state) => state.sendText);
  const [draft, setDraft] = useState('');
  const connected = status === 'connected' && !inputPaused;
  const modelReady = voiceControlsReady({ status, inputPaused, ...(backendPhase !== undefined ? { backendPhase } : {}) });

  const submitText = (): void => {
    if (!modelReady || !textChannel || draft.trim() === '') return;
    if (sendText(draft)) setDraft('');
  };

  return (
    <div className="cpm-voicebar cpm-cw-voicebar">
      <VuMeter level={micLevel} muted={muted && modelReady} width={44} height={18} mutedCaption={null} />
      <Tooltip title={muted ? t.unmute : t.muteTooltip}>
        <Button
          aria-label={muted ? t.unmute : t.mute}
          icon={muted ? <AudioMutedOutlined /> : <AudioOutlined />}
          type={muted ? 'primary' : 'default'}
          danger={muted}
          disabled={!modelReady}
          onClick={() => setMuted(!muted)}
          style={muted ? { fontWeight: 600 } : undefined}
        >
          {muted ? t.muted : undefined}
        </Button>
      </Tooltip>
      <AudioDeviceButton variant="voicebar" />
      <VisionButton variant="voicebar" disabled={!modelReady} />
      <Button type="primary" danger className="cpm-btn-accent" icon={<StopOutlined />} disabled={!modelReady} onClick={interrupt} style={{ fontWeight: 600, background: ACCENT, borderColor: ACCENT }}>
        {t.interrupt}
      </Button>
      <Input
        placeholder={!modelReady && connected ? t.textPreparing : textChannel ? t.textPlaceholder : t.textUnsupported}
        disabled={!modelReady || !textChannel}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onPressEnter={submitText}
        suffix={<SendOutlined style={{ color: TEXT_SECONDARY, cursor: 'pointer' }} onClick={submitText} />}
        style={{ flex: 1, minWidth: 120 }}
        aria-label={t.textInput}
      />
      <Button danger icon={<CloseOutlined />} onClick={onEndSession} disabled={status === 'idle'}>
        {t.endSession}
      </Button>
    </div>
  );
}
