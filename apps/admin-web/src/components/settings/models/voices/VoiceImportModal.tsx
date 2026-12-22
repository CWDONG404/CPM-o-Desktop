/**
 * 「导入音频」弹窗：选文件（accept 音频）→ 超过上传上限就地拒绝（不读、不上传）→ 原文件字节 base64 + 文件名 → 服务端预检
 * （POST /voices/check：转换 + 修剪首尾静音 + 校验，不存）→ 时长 + 试听（原生媒体元素直接放原文件）+ 名字（默认取文件名去扩展名，≤40 字）→
 * 保存（POST /voices，同一份字节）。没通过的原因（服务端原话）与保存失败都就地显示；同一段声音已在库里 → toast「已经在音色库里了，叫 X」并关闭。
 * 走查定位：.cpm-voice-import-modal、选文件按钮 data-action="pick-file"、保存按钮 = 弹窗 OK（data-action="save-voice"）。
 */
import { useRef, useState } from 'react';
import { UploadOutlined } from '@ant-design/icons';
import { Button, Modal, message } from 'antd';
import { useMessages } from '../../../../i18n/messages';
import { DRAFT_PREVIEW_KEY, togglePreview, useVoicePreview } from '../../../../store/voicePreview';
import { VOICE_UPLOAD_MAX_BYTES, voiceNameFromFile, voiceNameValid } from '../../../../utils/voiceLibrary';
import { ADVANCED_MODAL_Z_INDEX } from '../../compact/compactModel';
import { tooLargeText, useVoiceDraft } from './voiceDraft';
import { VoiceDraftPanel } from './VoiceDraftPanel';

export interface VoiceImportModalProps {
  open: boolean;
  onClose(): void;
}

export function VoiceImportModal({ open, onClose }: VoiceImportModalProps) {
  const m = useMessages();
  const words = m.voices;
  const draft = useVoiceDraft(words);
  const [name, setName] = useState('');
  const [saveError, setSaveError] = useState<string>();
  const inputRef = useRef<HTMLInputElement>(null);
  const playing = useVoicePreview((state) => state.playingKey === DRAFT_PREVIEW_KEY);

  const close = (): void => {
    draft.reset();
    setName('');
    setSaveError(undefined);
    onClose();
  };
  const pick = (file: File | undefined): void => {
    if (file === undefined) return;
    setSaveError(undefined);
    setName(voiceNameFromFile(file.name));
    if (file.size > VOICE_UPLOAD_MAX_BYTES) {
      draft.fail(tooLargeText(file.size, words));
      return;
    }
    void draft.process({ bytes: file.arrayBuffer().then((buffer) => new Uint8Array(buffer)), filename: file.name, preview: file });
  };
  const save = async (): Promise<void> => {
    setSaveError(undefined);
    try {
      const saved = await draft.save(name, 'import');
      if (saved.duplicate) void message.info(words.draft.duplicate(saved.name), 6);
      else void message.success(words.draft.saved(saved.name));
      close();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  };
  const ready = draft.state.kind === 'ready';
  return (
    <Modal
      open={open}
      title={words.importModal.title}
      className="cpm-voice-import-modal"
      okText={words.draft.save}
      cancelText={m.common.cancel}
      okButtonProps={{ disabled: !ready || !voiceNameValid(name), ...({ 'data-action': 'save-voice' } as object) }}
      confirmLoading={draft.saving}
      onOk={() => void save()}
      onCancel={close}
      zIndex={ADVANCED_MODAL_Z_INDEX}
      width={480}
      centered
      destroyOnHidden
    >
      <div className="cpm-voice-modal-body">
        <div className="cpm-voice-modal-hint">{words.importModal.hint}</div>
        <div>
          <input
            ref={inputRef}
            type="file"
            accept="audio/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.oga,.opus,.webm"
            style={{ display: 'none' }}
            onChange={(event) => {
              pick(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
          <Button icon={<UploadOutlined />} data-action="pick-file" disabled={draft.state.kind === 'processing'} onClick={() => inputRef.current?.click()}>
            {draft.state.kind === 'idle' ? words.importModal.pick : words.importModal.repick}
          </Button>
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
