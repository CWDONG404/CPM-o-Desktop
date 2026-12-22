/**
 * 待保存片段的一块（导入 / 录制弹窗共用，纯 props）：处理中转圈 / 没通过的原因（服务端给的原话，或文件太大、麦克风问题）/
 * 处理好的：时长（服务端剪过首尾静音时注明）+ 试听 + 名字输入（≤40 字）+ 保存失败的原因。
 * 走查定位：.cpm-voice-draft[data-state=processing|problem|ready]、试听 data-action="preview-draft"、名字 .cpm-voice-draft-name。
 */
import { PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { Alert, Button, Input, Spin } from 'antd';
import type { Messages } from '../../../../i18n/messages';
import { VOICE_NAME_MAX, voiceNameValid } from '../../../../utils/voiceLibrary';
import { STATUS_CRITICAL } from '../../../../theme/tokens';
import { MicDeniedAction } from '../../../microphone/MicDeniedAction';
import type { DraftState } from './voiceDraft';

export interface VoiceDraftPanelProps {
  state: DraftState;
  words: Messages['voices'];
  name: string;
  onName(next: string): void;
  playing: boolean;
  onPreview(): void;
  /** 保存失败的原因（服务端原文）。 */
  saveError?: string;
}

export function VoiceDraftPanel({ state, words, name, onName, playing, onPreview, saveError }: VoiceDraftPanelProps) {
  const t = words.draft;
  if (state.kind === 'idle') return null;
  if (state.kind === 'processing') {
    return (
      <div className="cpm-voice-draft" data-state="processing">
        <div className="cpm-voice-draft-row">
          <Spin size="small" /> {t.processing}
        </div>
      </div>
    );
  }
  if (state.kind === 'problem') {
    return (
      <div className="cpm-voice-draft" data-state="problem">
        <Alert className="cpm-voice-draft-problem" type="warning" showIcon message={state.text} />
        {state.micDenied === true && <MicDeniedAction />}
      </div>
    );
  }
  const nameOk = voiceNameValid(name);
  return (
    <div className="cpm-voice-draft" data-state="ready">
      <div className="cpm-voice-draft-row">
        <Button size="small" data-action="preview-draft" data-state={playing ? 'playing' : 'idle'} icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />} onClick={onPreview}>
          {playing ? words.card.stop : words.card.play}
        </Button>
        {/* 服务端剪过首尾静音才带「已去掉首尾静音」 */}
        <span className="cpm-voice-draft-duration">{state.check.trimmedSec > 0 ? t.ready(state.check.durationSec) : words.card.duration(state.check.durationSec)}</span>
      </div>
      <label className="cpm-voice-draft-row">
        <span style={{ flex: 'none' }}>{t.nameLabel}</span>
        <Input
          className="cpm-voice-draft-name"
          value={name}
          maxLength={VOICE_NAME_MAX}
          placeholder={t.namePlaceholder}
          status={nameOk ? undefined : 'error'}
          onChange={(event) => onName(event.target.value)}
          style={{ flex: 1, minWidth: 160 }}
        />
      </label>
      {!nameOk && <div className="cpm-voice-draft-row" style={{ color: STATUS_CRITICAL }}>{t.nameInvalid(VOICE_NAME_MAX)}</div>}
      {saveError !== undefined && <Alert className="cpm-voice-draft-save-error" type="error" showIcon message={t.saveFailed(saveError)} />}
    </div>
  );
}
