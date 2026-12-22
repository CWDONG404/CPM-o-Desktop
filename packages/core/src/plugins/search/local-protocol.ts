/**
 * 本机 Embedding worker 与宿主的消息协议（同 asr/local-protocol.ts 模式）。
 *
 * ONNX 推理是 CPU 密集调用，放主线程会拖慢事件循环（音频时钟 / WS 心跳），所以跑在 worker_threads 里。
 * 停止握手与 ASR worker 完全相同（STOP/BUSY SharedArrayBuffer）。
 */

export const EMBED_CONTROL_STOP = 0;
export const EMBED_CONTROL_BUSY = 1;
export const EMBED_CONTROL_SLOTS = 2;
export const EMBED_WORKER_STOP_TIMEOUT_MS = 10_000;

/** transformers.js 的权重精度档：int8 → onnx/model_int8.onnx；q8 → onnx/model_quantized.onnx。 */
export type EmbeddingModelDtype = 'int8' | 'q8';

export interface EmbedWorkerData {
  /** 模型根目录（含 config.json / tokenizer.json / tokenizer_config.json / special_tokens_map.json / onnx/）。 */
  modelDir: string;
  /** 权重精度档（决定加载 onnx/ 下哪个文件）。 */
  dtype: EmbeddingModelDtype;
  /** 向量维度（384 / 1024）：加载后用一条探针核对，不等视为清单错误直接 fatal，绝不静默裁切。 */
  dim: number;
  /** 每条文本前缀（e5 系列要求 "query: " / "passage: "；对称检索两侧都用 "query: "）。 */
  textPrefix: string;
  /** 停止握手控制块（宿主已预置 BUSY=1）。 */
  control: Int32Array;
}

/** 宿主 → worker。 */
export type EmbedWorkerRequest =
  | { type: 'embed'; id: number; texts: string[] }
  | { type: 'stop' };

/** worker → 宿主。embed-error = 单批失败，worker 继续活；fatal = 初始化失败。 */
export type EmbedWorkerEvent =
  | { type: 'ready'; loadMs: number }
  | { type: 'result'; id: number; embeddings: Float32Array[] }
  | { type: 'embed-error'; id: number; error: string }
  | { type: 'fatal'; error: string };
