/**
 * 声纹 worker 与宿主的消息协议（同 asr/local-protocol.ts 模式）。
 *
 * 停止握手：STOP/BUSY SharedArrayBuffer，与 ASR worker 完全相同的原理——
 * sherpa native 调用中被 terminate 会 SIGABRT 整个进程，必须等它走出 native 段。
 * 详细原理见 asr/local-protocol.ts。
 */

/** 控制块槽位：宿主请求停止。 */
export const SPEAKER_CONTROL_STOP = 0;
/** 控制块槽位：worker 正处于 native 段。 */
export const SPEAKER_CONTROL_BUSY = 1;
/** 控制块槽位数。 */
export const SPEAKER_CONTROL_SLOTS = 2;
/** 退役宽限（ms）：模型构造实测约 0.15s、单次 compute 约 40ms，远小于它。 */
export const SPEAKER_WORKER_STOP_TIMEOUT_MS = 10_000;

export interface SpeakerWorkerData {
  /** sherpa SpeakerEmbeddingExtractor model 路径。 */
  modelPath: string;
  numThreads: number;
  /**
   * 加载前校验的 SHA256（空串 = 不校验）。损坏 / 截断的 .onnx 会让 ORT 抛出 C++ 层未捕获异常、
   * 直接 abort 整个进程（ASR 实测），所以必须先验过再交给 sherpa。
   */
  modelSha256: string;
  /** 停止握手控制块（宿主已预置 BUSY=1）。 */
  control: Int32Array;
}

/** 宿主 → worker。 */
export type SpeakerWorkerRequest =
  | {
      type: 'embed';
      id: number;
      /** PCM16 s16le 16kHz mono，base64 编码。 */
      pcm16b64: string;
    }
  | { type: 'stop' };

/** worker → 宿主。embed-error = 单条失败，worker 继续活着；fatal = 模型校验 / 加载失败，不重启。 */
export type SpeakerWorkerEvent =
  | { type: 'ready'; loadMs: number; dim: number }
  | { type: 'result'; id: number; embedding: number[]; computeMs: number }
  | { type: 'embed-error'; id: number; error: string }
  | { type: 'fatal'; error: string };
