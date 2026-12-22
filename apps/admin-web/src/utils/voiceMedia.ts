/**
 * 「录一段」的采集（只在浏览器里跑；单测注入假的采集函数 test/voice-audio.test.ts）：
 * 用会话同款的采集管线 utils/audio.createMicCapture（AudioWorklet 降采样出 16 kHz PCM16 块，桌面壳里会话一直这么用）——
 * 收块攒起来、电平读 capture.readLevel()、满 maxSec 秒就不再收（调用方据 full() 自动停）；stop() 关掉采集（放掉麦克风）并把
 * 攒下的 PCM16 拼成 WAV（44 字节头，不解码）交回；cancel() 丢弃。
 * 麦克风：优先用「音频设备」面板选的输入设备（store/audioDevices 的记忆），那个设备不在 / 被占用时按会话同一规则
 * （shouldFallBackToDefault）退回系统默认；权限被拒、没有设备如实报（VoiceMediaError.kind 供界面选文案），不兜底。
 * 转换 / 修剪 / 时长校验全在服务端（POST /voices/check）。
 */
import { createMicCapture, type MicCapture } from './audio';
import { micErrorOf as classifyMicError } from './micMedia';
import { loadAudioDevicePrefs, shouldFallBackToDefault } from '../store/audioDevices';
import { pcm16Length, pcm16ToWav } from './voiceAudio';
import { VOICE_RECORD_MAX_SEC, VOICE_SAMPLE_RATE } from './voiceLibrary';

export type VoiceMediaErrorKind = 'unsupported' | 'mic-denied' | 'mic-missing' | 'mic-failed';

export class VoiceMediaError extends Error {
  constructor(
    readonly kind: VoiceMediaErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceMediaError';
  }
}

/** 打开采集（生产 = createMicCapture；测试注入假的）。deviceId 缺省 = 系统默认。 */
export type OpenVoiceCapture = (onChunk: (pcm16: Int16Array) => void, deviceId: string | undefined) => Promise<Pick<MicCapture, 'readLevel' | 'close' | 'label'>>;

const openMicCapture: OpenVoiceCapture = (onChunk, deviceId) => createMicCapture(onChunk, deviceId !== undefined ? { deviceId } : {});

export interface VoiceRecorded {
  wav: Uint8Array;
  /** 录到的样本数（0 = 一点声音都没进来）。 */
  samples: number;
  durationSec: number;
}

export interface VoiceRecording {
  /** 实际在用的麦克风名（浏览器没给时空串）。 */
  readonly label: string;
  /** 当前电平 0..1。 */
  level(): number;
  /** 已录到的秒数（按样本数算）。 */
  elapsedSec(): number;
  /** 已满 maxSec（之后到的块不再收）。 */
  full(): boolean;
  /** 停止：放掉麦克风，交回 WAV。 */
  stop(): VoiceRecorded;
  /** 丢弃：放掉麦克风。 */
  cancel(): void;
}

export interface StartVoiceRecordingOptions {
  /** 指定输入设备；缺省读「音频设备」面板的记忆（没选过 = 系统默认）。 */
  deviceId?: string;
  maxSec?: number;
  open?: OpenVoiceCapture;
}

/** getUserMedia / 采集管线的失败 → 界面原因（归类复用 utils/micMedia.micErrorOf；VoiceMediaError 的语义不变）。 */
export function micErrorOf(cause: unknown): VoiceMediaError {
  const text = cause instanceof Error ? cause.message : String(cause);
  const code = classifyMicError(cause);
  const kind: VoiceMediaErrorKind = code === 'mic-busy' ? 'mic-failed' : code;
  return new VoiceMediaError(kind, text);
}

function captureSupported(): boolean {
  const g = globalThis as unknown as { navigator?: Navigator; AudioContext?: unknown; AudioWorkletNode?: unknown };
  return g.navigator?.mediaDevices?.getUserMedia !== undefined && g.AudioContext !== undefined && g.AudioWorkletNode !== undefined;
}

export async function startVoiceRecording(options: StartVoiceRecordingOptions = {}): Promise<VoiceRecording> {
  const injected = options.open !== undefined;
  if (!injected && !captureSupported()) throw new VoiceMediaError('unsupported', 'microphone capture unavailable');
  const open = options.open ?? openMicCapture;
  const maxSamples = Math.round((options.maxSec ?? VOICE_RECORD_MAX_SEC) * VOICE_SAMPLE_RATE);
  const chunks: Int16Array[] = [];
  let samples = 0;
  let accepting = true;
  const onChunk = (pcm16: Int16Array): void => {
    if (!accepting || samples >= maxSamples) return;
    const room = maxSamples - samples;
    // 块是采集管线复用的缓冲也不怕：这里拷一份
    const part = pcm16.length > room ? pcm16.slice(0, room) : pcm16.slice();
    chunks.push(part);
    samples += part.length;
  };
  const preferred = options.deviceId ?? loadAudioDevicePrefs().input?.deviceId;
  let capture: Awaited<ReturnType<OpenVoiceCapture>>;
  try {
    capture = await open(onChunk, preferred);
  } catch (cause) {
    if (preferred === undefined || !shouldFallBackToDefault(cause)) throw micErrorOf(cause);
    try {
      capture = await open(onChunk, undefined);
    } catch (again) {
      throw micErrorOf(again);
    }
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    accepting = false;
    capture.close();
  };
  return {
    label: capture.label,
    level: () => (released ? 0 : capture.readLevel()),
    elapsedSec: () => samples / VOICE_SAMPLE_RATE,
    full: () => samples >= maxSamples,
    stop: () => {
      release();
      return { wav: pcm16ToWav(chunks), samples: pcm16Length(chunks), durationSec: samples / VOICE_SAMPLE_RATE };
    },
    cancel: () => {
      release();
      chunks.length = 0;
      samples = 0;
    },
  };
}
