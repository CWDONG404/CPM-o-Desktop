/**
 * 账号级声纹录入（设置 › 权限与安全 › 声纹锁 的「我的声纹」卡）：
 * - enroll / clear 两个 mutation（成功后把返回的新 SpeakerLockStatus 写回 /speaker-lock/status 缓存并失效就绪体检，
 *   口径与 useSpeakerLockActions.settle 一致）；
 * - 录音状态机（idle / recording / encoding）：点开始 → createMicCapture 产 16kHz PCM16 块，攒满约 VOICEPRINT_TARGET_SEC
 *   秒自动停、或用户点停止；停止时 close 采集、拼成一段 Int16Array、int16ToBase64 后调 enroll；不足 VOICEPRINT_MIN_SEC 秒
 *   前端就拦下不发（走 onTooShort）。采集永远能被组件卸载时清理（close capture）。
 * 用户可见文案不进这里：成功 / 失败 / 太短 / 打不开麦克风都经 handlers 回调交给组件用 i18n 透出。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { clearSpeakerLockVoiceprint, enrollSpeakerLockVoiceprint } from '../api/admin';
import type { SpeakerLockStatus } from '../types/api';
import { MIC_TARGET_SAMPLE_RATE, createMicCapture, int16ToBase64, type MicCapture } from '../utils/audio';
import { SPEAKER_LOCK_STATUS_QUERY_KEY } from './useSpeakerLockModel';
import { PRECHECK_QUERY_KEY } from './useSetupChecklist';

/** 录满这么多秒自动停（可见倒计时的目标）。 */
export const VOICEPRINT_TARGET_SEC = 6;
/** 后端要求 ≥3s；不足前端直接拦下不发。 */
export const VOICEPRINT_MIN_SEC = 3;

/** 录音状态机：空闲 / 录音中 / 编码并提交中。 */
export type VoiceprintPhase = 'idle' | 'recording' | 'encoding';

/** 录音 / 录入过程里需要向用户透出的事件（文案在组件侧用 i18n 给）。 */
export interface VoiceprintRecorderHandlers {
  /** 录音时长不足 VOICEPRINT_MIN_SEC 秒。 */
  onTooShort?: () => void;
  /** 打不开麦克风（getUserMedia / AudioWorklet 失败）。 */
  onMicError?: (error: unknown) => void;
  /** 录入成功（后端已接受并返回新状态）。 */
  onEnrolled?: () => void;
  /** 录入失败（后端 400 + 原因，或网络错误）。 */
  onEnrollError?: (error: unknown) => void;
}

export interface SpeakerVoiceprintController {
  phase: VoiceprintPhase;
  /** 已录入的时长（秒，带小数；倒计时 / 进度条用）。 */
  recordedSec: number;
  targetSec: number;
  minSec: number;
  /** 开始录音（异步打开麦克风；失败走 onMicError）。 */
  start: () => void;
  /** 停止并提交（也用于自动停）。 */
  stop: () => void;
  enroll: ReturnType<typeof useMutation<SpeakerLockStatus, Error, { pcm16: string; durationSec: number }>>;
  clear: ReturnType<typeof useMutation<SpeakerLockStatus, Error, void>>;
}

export function useSpeakerVoiceprint(handlers: VoiceprintRecorderHandlers = {}): SpeakerVoiceprintController {
  const queryClient = useQueryClient();
  const settle = (status: SpeakerLockStatus): void => {
    queryClient.setQueryData(SPEAKER_LOCK_STATUS_QUERY_KEY, status);
    void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
  };
  const enroll = useMutation({
    mutationFn: ({ pcm16, durationSec }: { pcm16: string; durationSec: number }) => enrollSpeakerLockVoiceprint(pcm16, durationSec),
    onSuccess: settle,
  });
  const clear = useMutation({ mutationFn: () => clearSpeakerLockVoiceprint(), onSuccess: settle });

  const [phase, setPhase] = useState<VoiceprintPhase>('idle');
  const [recordedSamples, setRecordedSamples] = useState(0);

  // 录音是命令式的（麦克风回调在 React 外），状态存 ref，渲染只读 state。
  const activeRef = useRef(false);
  const captureRef = useRef<MicCapture | null>(null);
  const chunksRef = useRef<Int16Array[]>([]);
  const samplesRef = useRef(0);
  // handlers / enroll 用 ref 取最新，麦克风回调闭包里不吃过期值。
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const enrollRef = useRef(enroll);
  enrollRef.current = enroll;

  const resetRecording = useCallback((): void => {
    activeRef.current = false;
    captureRef.current?.close();
    captureRef.current = null;
    chunksRef.current = [];
    samplesRef.current = 0;
  }, []);

  /** 停止采集，校验时长后编码并提交（太短则放弃并提示）。 */
  const finalize = useCallback((): void => {
    if (!activeRef.current) return;
    activeRef.current = false;
    captureRef.current?.close();
    captureRef.current = null;
    const samples = samplesRef.current;
    const chunks = chunksRef.current;
    chunksRef.current = [];
    samplesRef.current = 0;
    setRecordedSamples(0);
    if (samples < VOICEPRINT_MIN_SEC * MIC_TARGET_SAMPLE_RATE) {
      setPhase('idle');
      handlersRef.current.onTooShort?.();
      return;
    }
    const merged = new Int16Array(samples);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const durationSec = samples / MIC_TARGET_SAMPLE_RATE;
    setPhase('encoding');
    enrollRef.current.mutate(
      { pcm16: int16ToBase64(merged), durationSec },
      {
        onSuccess: () => handlersRef.current.onEnrolled?.(),
        onError: (error) => handlersRef.current.onEnrollError?.(error),
        onSettled: () => setPhase('idle'),
      },
    );
  }, []);
  // 自动停（录满目标时长）在麦克风回调里触发，用 ref 取最新 finalize。
  const finalizeRef = useRef(finalize);
  finalizeRef.current = finalize;

  const start = useCallback((): void => {
    if (activeRef.current) return;
    activeRef.current = true;
    chunksRef.current = [];
    samplesRef.current = 0;
    setRecordedSamples(0);
    setPhase('recording');
    void createMicCapture((pcm16) => {
      if (!activeRef.current) return; // 停止后迟到的块：丢弃
      chunksRef.current.push(pcm16);
      samplesRef.current += pcm16.length;
      setRecordedSamples(samplesRef.current);
      if (samplesRef.current >= VOICEPRINT_TARGET_SEC * MIC_TARGET_SAMPLE_RATE) finalizeRef.current();
    })
      .then((capture) => {
        // 打开麦克风是异步的：这期间若已停止 / 卸载（activeRef 被清），直接放掉麦克风
        if (!activeRef.current) {
          capture.close();
          return;
        }
        captureRef.current = capture;
      })
      .catch((error) => {
        activeRef.current = false;
        setPhase('idle');
        setRecordedSamples(0);
        handlersRef.current.onMicError?.(error);
      });
  }, []);

  // 组件卸载：放掉麦克风（录音中途离开设置页也不留着麦克风指示灯）
  useEffect(() => resetRecording, [resetRecording]);

  return {
    phase,
    recordedSec: recordedSamples / MIC_TARGET_SAMPLE_RATE,
    targetSec: VOICEPRINT_TARGET_SEC,
    minSec: VOICEPRINT_MIN_SEC,
    start,
    stop: finalize,
    enroll,
    clear,
  };
}
