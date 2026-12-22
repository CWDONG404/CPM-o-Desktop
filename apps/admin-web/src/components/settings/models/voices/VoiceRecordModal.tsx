/**
 * 「录一段」弹窗：一句朗读文案（按界面语言）+「建议录 6–10 秒，安静环境、正常语速」→ 开始录音（会话同款采集管线 utils/voiceMedia：
 * 计时按录到的样本算 + 电平 + 实际在用的麦克风名，满 15 秒自动停）→ 停止后把 16k PCM16 拼成 WAV（不解码）交服务端预检
 * （转换 + 修剪首尾静音 + 校验）→ 先试听（原生媒体元素放这段 WAV）→「重录」/「保存」（名字默认「我的声音 N」，可改）。
 * 拿不到麦克风（拒绝 / 没设备）如实说明，不兜底；一点声音都没录进来也如实说；关弹窗 / 重录 / 卸载时一律放掉麦克风。
 * 走查定位：.cpm-voice-record-modal、开始 data-action="start-recording"、停止 data-action="stop-recording"、
 * 重录 data-action="rerecord"、保存 data-action="save-voice"、录音中 .cpm-voice-recorder[data-state=recording]。
 */
import { useEffect, useRef, useState } from 'react';
import { AudioOutlined, BorderOutlined, RedoOutlined } from '@ant-design/icons';
import { Button, Modal, message } from 'antd';
import { useMessages } from '../../../../i18n/messages';
import { useVoiceList } from '../../../../hooks/useVoices';
import { DRAFT_PREVIEW_KEY, togglePreview, useVoicePreview } from '../../../../store/voicePreview';
import { VOICE_RECORDING_FILENAME, VOICE_RECORD_MAX_SEC, VOICE_RECORD_SUGGESTED_SEC, nextRecordName, voiceDisplayName, voiceNameValid } from '../../../../utils/voiceLibrary';
import { startVoiceRecording, VoiceMediaError, type VoiceRecording } from '../../../../utils/voiceMedia';
import { VuMeter } from '../../../VuMeter';
import { ADVANCED_MODAL_Z_INDEX } from '../../compact/compactModel';
import { mediaErrorText, useVoiceDraft } from './voiceDraft';
import { VoiceDraftPanel } from './VoiceDraftPanel';

export interface VoiceRecordModalProps {
  open: boolean;
  onClose(): void;
}

const TICK_MS = 80;
/** 墙钟兜底：采集管线迟迟不出块时（计时一直是 0），超过上限这么多秒也停下（停下后如实报「没有录到声音」）。 */
const WALL_CLOCK_SLACK_SEC = 2;

export function VoiceRecordModal({ open, onClose }: VoiceRecordModalProps) {
  const m = useMessages();
  const words = m.voices;
  const t = words.recordModal;
  const draft = useVoiceDraft(words);
  const voices = useVoiceList();
  const [name, setName] = useState('');
  const [saveError, setSaveError] = useState<string>();
  const [recording, setRecording] = useState(false);
  const [starting, setStarting] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [device, setDevice] = useState('');
  const recorderRef = useRef<VoiceRecording | null>(null);
  const stoppingRef = useRef(false);
  const playing = useVoicePreview((state) => state.playingKey === DRAFT_PREVIEW_KEY);

  const cancelRecording = (): void => {
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setRecording(false);
    setLevel(0);
  };
  // 卸载（含设置弹窗整体关掉）时也停掉麦克风
  useEffect(() => () => recorderRef.current?.cancel(), []);

  const stop = async (): Promise<void> => {
    const recorder = recorderRef.current;
    if (recorder === null || stoppingRef.current) return;
    stoppingRef.current = true;
    recorderRef.current = null;
    setRecording(false);
    setLevel(0);
    try {
      const recorded = recorder.stop();
      // 一个样本都没进来：采集没出声（麦克风没声 / 被系统静音），如实说，不上传空文件
      if (recorded.samples === 0) draft.fail(t.nothingCaptured);
      else await draft.process({ bytes: recorded.wav, filename: VOICE_RECORDING_FILENAME, preview: new Blob([recorded.wav], { type: 'audio/wav' }) });
    } finally {
      stoppingRef.current = false;
    }
  };

  const start = async (): Promise<void> => {
    setSaveError(undefined);
    draft.reset();
    setStarting(true);
    try {
      const recorder = await startVoiceRecording();
      recorderRef.current = recorder;
      setDevice(recorder.label);
      setElapsed(0);
      setRecording(true);
      setName((current) => (current.trim() !== '' ? current : nextRecordName(t.defaultName, (voices.data ?? []).map((voice) => voiceDisplayName(voice, words.names)))));
    } catch (error) {
      // 权限被拒：文字之外给「打开麦克风权限设置」按钮（macOS TCC 拒过一次就不再弹窗）
      draft.fail(mediaErrorText(error, words), error instanceof VoiceMediaError && error.kind === 'mic-denied');
    } finally {
      setStarting(false);
    }
  };

  // 录音中：计时（按录到的样本）+ 电平；录满 VOICE_RECORD_MAX_SEC 自动停（墙钟多给几秒兜底）
  useEffect(() => {
    if (!recording) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      const recorder = recorderRef.current;
      if (recorder === null) return;
      setElapsed(recorder.elapsedSec());
      setLevel(recorder.level());
      if (recorder.full() || (Date.now() - startedAt) / 1000 >= VOICE_RECORD_MAX_SEC + WALL_CLOCK_SLACK_SEC) void stop();
    }, TICK_MS);
    return () => window.clearInterval(timer);
    // stop 只读 ref，不随渲染变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording]);

  const close = (): void => {
    cancelRecording();
    draft.reset();
    setName('');
    setSaveError(undefined);
    onClose();
  };
  const save = async (): Promise<void> => {
    setSaveError(undefined);
    try {
      const saved = await draft.save(name, 'record');
      if (saved.duplicate) void message.info(words.draft.duplicate(saved.name), 6);
      else void message.success(words.draft.saved(saved.name));
      close();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  };

  const ready = draft.state.kind === 'ready';
  const busy = recording || starting || draft.state.kind === 'processing';
  const footer = [
    <Button key="cancel" onClick={close}>
      {m.common.cancel}
    </Button>,
    ...(draft.state.kind === 'ready' || draft.state.kind === 'problem'
      ? [
          <Button key="rerecord" icon={<RedoOutlined />} data-action="rerecord" onClick={() => void start()}>
            {t.rerecord}
          </Button>,
        ]
      : []),
    ...(ready
      ? [
          <Button key="save" type="primary" data-action="save-voice" disabled={!voiceNameValid(name)} loading={draft.saving} onClick={() => void save()}>
            {words.draft.save}
          </Button>,
        ]
      : []),
  ];
  return (
    <Modal open={open} title={t.title} className="cpm-voice-record-modal" footer={footer} onCancel={close} zIndex={ADVANCED_MODAL_Z_INDEX} width={480} centered destroyOnHidden maskClosable={!busy}>
      <div className="cpm-voice-modal-body">
        <div className="cpm-voice-modal-hint">{t.scriptLead}</div>
        <div className="cpm-voice-script">{t.script}</div>
        <div className="cpm-voice-modal-hint">{t.tip(VOICE_RECORD_SUGGESTED_SEC[0], VOICE_RECORD_SUGGESTED_SEC[1])}</div>
        <div className="cpm-voice-recorder" data-state={recording ? 'recording' : 'idle'}>
          {recording ? (
            <>
              <Button danger icon={<BorderOutlined />} data-action="stop-recording" onClick={() => void stop()}>
                {t.stop}
              </Button>
              <span className="cpm-voice-recorder-clock">{t.recording(Math.floor(elapsed))}</span>
              <div style={{ flex: 1, minWidth: 120 }} title={t.level}>
                <VuMeter level={level} mutedCaption={null} />
              </div>
              <span className="cpm-voice-recorder-clock">{t.autoStop(VOICE_RECORD_MAX_SEC)}</span>
              {device !== '' && (
                <span className="cpm-voice-recorder-clock cpm-voice-recorder-device" style={{ flexBasis: '100%' }}>
                  {t.device(device)}
                </span>
              )}
            </>
          ) : (
            draft.state.kind === 'idle' && (
              <Button type="primary" icon={<AudioOutlined />} data-action="start-recording" loading={starting} onClick={() => void start()}>
                {t.start}
              </Button>
            )
          )}
        </div>
        <VoiceDraftPanel
          state={draft.state}
          words={words}
          name={name}
          onName={setName}
          playing={playing}
          onPreview={() => draft.state.kind === 'ready' && togglePreview(DRAFT_PREVIEW_KEY, draft.state.url, () => void message.error(words.card.playFailed))}
          {...(saveError !== undefined ? { saveError } : {})}
        />
      </div>
    </Modal>
  );
}
