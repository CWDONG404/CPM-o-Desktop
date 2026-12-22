/**
 * 导入 / 录制得到的待保存片段（两个弹窗共用）。前端不解码、不修剪、不校验——只传原文件字节，单一事实源在服务端：
 * - runVoiceCheck（单测）：超过上传上限就地拒绝（不上传）→ 转 base64 → POST /voices/check（服务端转换 + 修剪首尾静音 + 校验，不存）；
 *   不合格时服务端回 400，msg 是现成的人话（已按界面语言），原样展示；网络等其它失败包一句「没能处理这段音频」。
 * - useVoiceDraft：持有状态与试听地址（导入 = 原文件、录一段 = 拼好的 WAV，交给原生媒体元素播放；换段 / 关闭时回收），
 *   save(name, source) = POST /voices（同一份字节 + filename），回 { name, duplicate } 供弹窗 toast；失败抛服务端原因。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceCheckRequest, VoiceCheckResult, VoiceInfo } from '@cpmo/protocol';
import { ApiError } from '../../../../api/http';
import { checkVoice } from '../../../../api/voices';
import { useVoiceLibraryMutations } from '../../../../hooks/useVoices';
import type { Messages } from '../../../../i18n/messages';
import { DRAFT_PREVIEW_KEY, useVoicePreview } from '../../../../store/voicePreview';
import { bytesToBase64 } from '../../../../utils/voiceAudio';
import { VoiceMediaError } from '../../../../utils/voiceMedia';
import { VOICE_UPLOAD_MAX_BYTES, voiceDisplayName } from '../../../../utils/voiceLibrary';

type VoicesText = Messages['voices'];

export type DraftState =
  | { kind: 'idle' }
  | { kind: 'processing' }
  | { kind: 'problem'; text: string; micDenied?: boolean }
  | { kind: 'ready'; check: VoiceCheckResult; audio: string; filename: string; url: string };

const MB = 1024 * 1024;

/** 超过上传上限的说法（MB 保留一位小数）。 */
export function tooLargeText(bytes: number, words: VoicesText): string {
  return words.draft.problem.tooLarge(Math.round((bytes / MB) * 10) / 10, Math.round(VOICE_UPLOAD_MAX_BYTES / MB));
}

/** 麦克风 / 采集失败的说法。 */
export function mediaErrorText(error: unknown, words: VoicesText): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (!(error instanceof VoiceMediaError)) return words.recordModal.micFailed(reason);
  switch (error.kind) {
    case 'unsupported':
      return words.recordModal.unsupported;
    case 'mic-denied':
      return words.recordModal.micDenied;
    case 'mic-missing':
      return words.recordModal.micMissing;
    default:
      return words.recordModal.micFailed(reason);
  }
}

export type VoiceCheckOutcome = { ok: true; check: VoiceCheckResult; audio: string } | { ok: false; text: string };

/** 预检一段原始字节（check 可注入，单测用）。 */
export async function runVoiceCheck(bytes: Uint8Array, filename: string, words: VoicesText, check: (request: VoiceCheckRequest) => Promise<VoiceCheckResult> = checkVoice): Promise<VoiceCheckOutcome> {
  if (bytes.length > VOICE_UPLOAD_MAX_BYTES) return { ok: false, text: tooLargeText(bytes.length, words) };
  const audio = bytesToBase64(bytes);
  try {
    return { ok: true, check: await check({ audio, filename }), audio };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, text: error.message };
    return { ok: false, text: words.draft.problem.checkFailed(error instanceof Error ? error.message : String(error)) };
  }
}

export interface DraftSource {
  /** 原文件字节（读文件可能还在进行中）。 */
  bytes: Uint8Array | Promise<Uint8Array>;
  /** 格式提示（导入 = 原文件名；录一段 = recording.wav）。 */
  filename: string;
  /** 试听用的原始媒体（导入 = 文件本身；录一段 = WAV）。 */
  preview: Blob;
}

export interface SavedDraft {
  /** 库里的那条（duplicate 时是已有的那条）。 */
  voice: VoiceInfo;
  duplicate: boolean;
  /** 显示名（随包按当前语言）。 */
  name: string;
}

export function useVoiceDraft(words: VoicesText) {
  const [state, setState] = useState<DraftState>({ kind: 'idle' });
  const urlRef = useRef<string>();
  const serialRef = useRef(0);
  const { create } = useVoiceLibraryMutations();

  const release = useCallback((): void => {
    const preview = useVoicePreview.getState();
    if (preview.playingKey === DRAFT_PREVIEW_KEY) preview.stop();
    if (urlRef.current !== undefined) URL.revokeObjectURL(urlRef.current);
    urlRef.current = undefined;
  }, []);

  const reset = useCallback((): void => {
    serialRef.current += 1;
    release();
    setState({ kind: 'idle' });
  }, [release]);

  /** 拿不到可提交的音频（麦克风 / 采集失败、文件太大）也落到同一块提示里；micDenied 时面板会给「打开麦克风权限设置」按钮。 */
  const fail = useCallback(
    (text: string, micDenied = false): void => {
      serialRef.current += 1;
      release();
      setState({ kind: 'problem', text, ...(micDenied ? { micDenied: true } : {}) });
    },
    [release],
  );

  const process = useCallback(
    async (source: DraftSource): Promise<void> => {
      const serial = (serialRef.current += 1);
      release();
      setState({ kind: 'processing' });
      let outcome: VoiceCheckOutcome;
      try {
        outcome = await runVoiceCheck(await source.bytes, source.filename, words);
      } catch (error) {
        // 读文件失败
        outcome = { ok: false, text: words.draft.problem.checkFailed(error instanceof Error ? error.message : String(error)) };
      }
      if (serial !== serialRef.current) return;
      if (!outcome.ok) {
        setState({ kind: 'problem', text: outcome.text });
        return;
      }
      const url = URL.createObjectURL(source.preview);
      urlRef.current = url;
      setState({ kind: 'ready', check: outcome.check, audio: outcome.audio, filename: source.filename, url });
    },
    [release, words],
  );

  const save = async (name: string, source: 'import' | 'record'): Promise<SavedDraft> => {
    if (state.kind !== 'ready') throw new Error('no audio');
    const result = await create.mutateAsync({ name: name.trim(), source, audio: state.audio, filename: state.filename });
    return { voice: result.voice, duplicate: result.duplicate, name: voiceDisplayName(result.voice, words.names) };
  };

  useEffect(() => release, [release]);

  return { state, process, fail, reset, save, saving: create.isPending };
}
