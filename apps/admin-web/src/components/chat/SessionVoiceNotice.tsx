/**
 * 对话页顶部提示区的「音色核对」一条（可关闭）：本场会话 session.state.voice.check 为 replaced / unreported 时出，
 * 说清模型服务没用选的音色 / 没确认（文案见 store/sessionVoice.sessionVoiceNoticeText）+「音色设置」打开设置的「音色」分组（VOICE_SETTINGS_PATH）。
 * 读 store 的最近一帧 session.state：持有窗口与跟随窗口都看得到；关掉后按「会话 + 结果」记住，换会话 / 结果变了再出。
 * 走查定位：.cpm-session-voice-notice[data-check=replaced|unreported]、「音色设置」data-action="voice-settings"。
 */
import { useState } from 'react';
import { Alert, Button } from 'antd';
import { useVoiceList } from '../../hooks/useVoices';
import { useMessages, type Messages } from '../../i18n/messages';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { openSettings } from '../../store/settingsModal';
import { sessionVoiceAlertKey, sessionVoiceAlertOf, sessionVoiceNoticeText, type SessionVoiceAlert } from '../../store/sessionVoice';
import { VOICE_SETTINGS_PATH } from '../../utils/voiceLibrary';

export interface SessionVoiceNoticeViewProps {
  alert: SessionVoiceAlert;
  text: string;
  words: Messages['voices'];
  onClose(): void;
  onOpenSettings(): void;
}

export function SessionVoiceNoticeView({ alert, text, words, onClose, onOpenSettings }: SessionVoiceNoticeViewProps) {
  return (
    <Alert
      className="cpm-session-voice-notice"
      data-check={alert}
      type="warning"
      showIcon
      closable
      onClose={onClose}
      message={text}
      action={
        <Button size="small" data-action="voice-settings" onClick={onOpenSettings}>
          {words.session.openSettings}
        </Button>
      }
    />
  );
}

export function SessionVoiceNotice() {
  const words = useMessages().voices;
  const session = useInteractionSessionStore((state) => state.session);
  const live = useInteractionSessionStore((state) => state.status !== 'idle' || state.followed !== null);
  const voices = useVoiceList();
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (session === null || !session.active || !live) return null;
  const alert = sessionVoiceAlertOf(session.voice);
  if (alert === undefined) return null;
  const key = sessionVoiceAlertKey(session, alert);
  const text = sessionVoiceNoticeText(session.voice, voices.data, words);
  if (dismissed === key || text === undefined) return null;
  return <SessionVoiceNoticeView alert={alert} text={text} words={words} onClose={() => setDismissed(key)} onOpenSettings={() => openSettings(VOICE_SETTINGS_PATH)} />;
}
