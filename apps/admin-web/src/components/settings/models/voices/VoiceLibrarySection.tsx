/**
 * 设置 › 音色 分组的音色库区块容器（modal/panes/VoicePane 渲染它；10-18 前在「模型与端点」的前台语音模型列表之后）：
 * 取数 = useVoiceSelection（o5-adapter.voice 当前值 / 锁定 / 协议 / 本场会话音色）+ 音色列表；视图 = VoiceLibraryView（纯 props）。
 * 动作：试听（一次只播一个，store/voicePreview）、选用（写配置；会话中 toast 说明下一场生效）、改名、删除（使用中的服务端 409，界面先禁用）、
 * 导入音频 / 录一段两个弹窗。
 */
import { useState } from 'react';
import { message } from 'antd';
import { voiceAudioUrl } from '../../../../api/voices';
import { useVoiceLibraryMutations, useVoiceList, useVoiceSelection } from '../../../../hooks/useVoices';
import { useMessages } from '../../../../i18n/messages';
import { togglePreview, useVoicePreview } from '../../../../store/voicePreview';
import { VoiceImportModal } from './VoiceImportModal';
import { VoiceLibraryView } from './VoiceLibraryView';
import { VoiceRecordModal } from './VoiceRecordModal';
import { voiceSectionModel, type VoiceCardModel } from './voiceLibraryModel';

const reasonOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

export interface VoiceLibrarySectionProps {
  /** 不出区块标题（分组头已经写着「音色」时），只留导入 / 录一段按钮。 */
  hideTitle?: boolean;
}

export function VoiceLibrarySection({ hideTitle = false }: VoiceLibrarySectionProps = {}) {
  const m = useMessages();
  const words = m.voices;
  const selection = useVoiceSelection();
  const list = useVoiceList();
  const { rename, remove } = useVoiceLibraryMutations();
  const playingKey = useVoicePreview((state) => state.playingKey);
  const [busyKey, setBusyKey] = useState<string>();
  const [dialog, setDialog] = useState<'import' | 'record' | null>(null);

  const model = voiceSectionModel({ voices: list.data, setting: selection.setting, refAudioLang: selection.refAudioLang, unavailable: selection.unavailable, dialect: selection.dialect, sessionVoice: selection.sessionVoice }, words);
  const onPreview = (card: VoiceCardModel): void => togglePreview(card.key, voiceAudioUrl(card.id), () => void message.error(words.card.playFailed));
  const onSelect = (card: VoiceCardModel): void => {
    setBusyKey(card.key);
    selection.select(card.id, () => setBusyKey(undefined));
  };
  const onRename = (card: VoiceCardModel, name: string): void => {
    setBusyKey(card.key);
    rename.mutate(
      { id: card.id, name },
      {
        onSuccess: () => void message.success(words.toast.renamed(name)),
        onError: (failure) => void message.error(words.toast.renameFailed(reasonOf(failure))),
        onSettled: () => setBusyKey(undefined),
      },
    );
  };
  const onDelete = (card: VoiceCardModel): void => {
    if (playingKey === card.key) useVoicePreview.getState().stop();
    setBusyKey(card.key);
    remove.mutate(card.id, {
      onSuccess: () => void message.success(words.toast.deleted(card.name)),
      onError: (failure) => void message.error(words.toast.deleteFailed(reasonOf(failure))),
      onSettled: () => setBusyKey(undefined),
    });
  };
  const loadError = list.error !== null && list.error !== undefined ? reasonOf(list.error) : undefined;
  return (
    <>
      <VoiceLibraryView
        model={model}
        hideTitle={hideTitle}
        words={words}
        common={m.common}
        loading={list.isLoading}
        {...(loadError !== undefined ? { loadError } : {})}
        playingKey={playingKey}
        {...(busyKey !== undefined ? { busyKey } : {})}
        onImport={() => setDialog('import')}
        onRecord={() => setDialog('record')}
        onPreview={onPreview}
        onSelect={onSelect}
        onRename={onRename}
        onDelete={onDelete}
        showAudioActions={selection.dialect !== 'semantic-v5'}
      />
      <VoiceImportModal open={dialog === 'import'} onClose={() => setDialog(null)} />
      <VoiceRecordModal open={dialog === 'record'} onClose={() => setDialog(null)} />
    </>
  );
}
