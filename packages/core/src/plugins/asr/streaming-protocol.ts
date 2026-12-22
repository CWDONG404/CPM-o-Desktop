/**
 * 流式转写宿主（streaming-engine.ts）⇄ worker（streaming-worker.ts）的消息（零依赖——worker 线程也加载它）。
 *
 * 两遍式的第一遍：说话期间按 128ms 块把 PCM 喂给 sherpa OnlineRecognizer，worker 节流回报临时全文（partial），
 * 收段时补一小段静音收尾、回报这一段最后的流式全文（done）。定稿不在这里出（离线模型出，见 local-worker.ts）。
 * 停止握手（STOP / BUSY 控制块）与离线 worker 完全相同，见 local-protocol.ts。
 */
import type { AsrVerifyFile } from './local-protocol';

export interface AsrStreamWorkerData {
  /** sherpa OnlineRecognizer 构造配置（宿主按模型生成，见 local-models.ts asrStreamingRecognizerConfig）。 */
  recognizerConfig: Record<string, unknown>;
  /** 构造识别器之前先校验 SHA256 的文件（本进程里没校验过的才带上；坏 .onnx 会让 ORT abort 整个进程）。 */
  verify: AsrVerifyFile[];
  /** 临时字最短下发间隔（ms）：同一段两次 partial 之间至少隔这么久；只在文字变了时下发。 */
  throttleMs: number;
  /** 收段时补的尾部静音（秒）：让模型把最后几帧吐出来。 */
  tailPaddingSeconds: number;
  /** 停止握手控制块（宿主已预置 BUSY=1）。 */
  control: Int32Array;
}

/** 宿主 → worker。audio.pcm = 16kHz mono PCM16 s16le（ArrayBuffer 转移所有权，不拷贝）。 */
export type AsrStreamRequest =
  | { type: 'begin'; id: string }
  | { type: 'audio'; id: string; pcm: ArrayBuffer }
  | { type: 'end'; id: string }
  | { type: 'cancel'; id: string }
  | { type: 'stop' };

/** worker → 宿主。stream-error = 单段失败（这一段不再出字，worker 继续活着）；fatal = 模型加载失败。 */
export type AsrStreamEvent =
  | { type: 'ready'; loadMs: number }
  | { type: 'partial'; id: string; text: string }
  | { type: 'done'; id: string; text: string; audioMs: number }
  | { type: 'stream-error'; id: string; error: string }
  | { type: 'fatal'; error: string };
