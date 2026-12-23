/**
 * 音色库 hooks（设置 › 音色 区块、开始页「音色」下拉、对话页核对提示共用）：
 * - useVoiceList：GET /voices，查询键 ['voices']；
 * - useVoiceLibraryMutations：新增 / 改名 / 删除，成功后失效 ['voices']（删除顺带失效配置：服务端可能因此改了什么都以重拉为准）；
 * - useVoiceSelection：读 o5-adapter.voice（当前值 / 配置文件锁定 / 老核心没有这个键）+ 运行协议（不是 semantic-v5 时选用不可用）+
 *   本场会话的音色（session.state.voice）；select(id) = useConfigMutation('o5-adapter') 写 { voice: id }，成功 toast——
 *   会话进行中时说明「这场会话仍用 X，新音色从下一场会话开始生效」。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { message } from 'antd';
import type { SessionVoiceState, VoiceCreateRequest, VoiceInfo } from '@cpmo/protocol';
import { createVoice, deleteVoice, fetchVoices, renameVoice } from '../api/voices';
import { useMessages } from '../i18n/messages';
import { useInteractionSessionStore } from '../store/interactionSession';
import { VOICES_QUERY_KEY, VOICE_CONFIG_KEY, VOICE_CONFIG_NAMESPACE, sessionVoiceName, voiceNameOfId, voiceRefAudioLangOf, voiceSettingOf, voiceUnavailableOf, type VoiceRefAudioLang, type VoiceSetting, type VoiceUnavailable } from '../utils/voiceLibrary';
import { useConfig, useConfigMutation } from './useConfig';
import { useVoiceDialect } from './useVoiceDialect';

export function useVoiceList() {
  return useQuery({ queryKey: VOICES_QUERY_KEY, queryFn: fetchVoices, retry: false, staleTime: 30_000 });
}

export function useVoiceLibraryMutations() {
  const queryClient = useQueryClient();
  const invalidate = (): void => void queryClient.invalidateQueries({ queryKey: VOICES_QUERY_KEY });
  const create = useMutation({ mutationFn: (request: VoiceCreateRequest) => createVoice(request), onSuccess: invalidate });
  const rename = useMutation({ mutationFn: ({ id, name }: { id: string; name: string }) => renameVoice(id, name), onSuccess: invalidate });
  const remove = useMutation({ mutationFn: (id: string) => deleteVoice(id), onSuccess: invalidate });
  return { create, rename, remove };
}

/** 本场会话的音色：会话活跃（本窗口持有或跟随）且 session.state 带了 voice 才有。 */
export function useSessionVoice(): SessionVoiceState | undefined {
  return useInteractionSessionStore((state) => (state.session?.active === true && (state.status !== 'idle' || state.followed !== null) ? state.session.voice : undefined));
}

/** 会话是否在进行中（本窗口持有或跟随）。 */
export function useSessionInProgress(): boolean {
  return useInteractionSessionStore((state) => state.session?.active === true && (state.status !== 'idle' || state.followed !== null));
}

export interface VoiceSelection {
  setting: VoiceSetting;
  /** 运行协议（o5-adapter.dialect；配置没到 = 空串）。 */
  dialect: string;
  refAudioLang?: VoiceRefAudioLang;
  /** 选用不可用的原因（协议）；可用 = undefined。 */
  unavailable: VoiceUnavailable | undefined;
  voices: VoiceInfo[] | undefined;
  /** 本场会话用的音色（会话进行中且是 semantic-v5 会话才有）。 */
  sessionVoice: SessionVoiceState | undefined;
  saving: boolean;
  /** 选用（写 o5-adapter.voice）；onSettled 在成功或失败后调用（卡片的忙碌态）。 */
  select(id: string, onSettled?: () => void): void;
}

export function useVoiceSelection(): VoiceSelection {
  const m = useMessages();
  const config = useConfig(VOICE_CONFIG_NAMESPACE);
  const mutation = useConfigMutation(VOICE_CONFIG_NAMESPACE);
  const dialect = useVoiceDialect();
  const list = useVoiceList();
  const sessionVoice = useSessionVoice();
  const inProgress = useSessionInProgress();
  const setting = voiceSettingOf(config.data?.fields);
  const refAudioLangValue = config.data?.fields.find((field) => field.key === 'refAudioLang')?.value;
  const refAudioLang = refAudioLangValue === 'zh' || refAudioLangValue === 'en' ? refAudioLangValue : undefined;
  const unavailable = config.data === undefined ? 'loading' : voiceUnavailableOf(dialect);
  const select = (id: string, onSettled?: () => void): void => {
    const words = m.voices;
    const name = voiceNameOfId(id, list.data, words.names);
    const selected = list.data?.find((voice) => voice.id === id);
    const refAudioLang = dialect === 'semantic-v5' ? voiceRefAudioLangOf(selected) : undefined;
    mutation.mutate(
      { [VOICE_CONFIG_KEY]: id, ...(refAudioLang !== undefined ? { refAudioLang } : {}) },
      {
        onSuccess: () => {
          // 会话进行中且选的不是本场会话正在用的：说明本场不变、下一场生效（改回本场用的那个就是普通的「已选用」）
          if (!inProgress || sessionVoice?.id === id) void message.success(words.toast.selected(name));
          else void message.info(words.toast.selectedNextSession(name, sessionVoice !== undefined ? sessionVoiceName(sessionVoice, list.data, words.names) : voiceNameOfId(setting.value ?? '', list.data, words.names)), 6);
        },
        onError: (failure) => void message.error(words.toast.selectFailed(failure instanceof Error ? failure.message : String(failure))),
        onSettled: () => onSettled?.(),
      },
    );
  };
  return { setting, dialect, refAudioLang, unavailable, voices: list.data, sessionVoice, saving: mutation.isPending, select };
}
