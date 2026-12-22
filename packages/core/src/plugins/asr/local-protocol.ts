/**
 * 本机转写宿主（local-engine.ts）⇄ worker（local-worker.ts）的消息与停止握手（零依赖——worker 线程也加载它）。
 *
 * 停止握手与 perception/kws-protocol.ts 同一套（那边有完整的原理说明，这里只复述要点）：
 * sherpa-onnx 的 native 调用（构造识别器约 0.4s、decode）返回前还要走 napi，env 一旦被标记终止，
 * node-addon-api 在回调里二次抛出 → std::terminate → 整个进程 SIGABRT。进程退出时 Node 对存活 worker
 * 走同一条终止路径，所以「没停就 exit」也会炸。于是绝不在 worker 可能处于 native 调用时 terminate：
 * - 控制块（SharedArrayBuffer 上的 Int32Array，两个槽，全部 Atomics 读写）：
 *   STOP=宿主置 1 请求停止（只置不清）；BUSY=worker 进 native 段前置 1、出来置 0 并 notify
 *   （宿主创建 worker 时预置 1：脚本加载 + 模型构造整段都算 native 段）；
 * - worker 进 native 段前「先置 BUSY 再读 STOP」，读到 1 就不进、在安全点 process.exit(0)；
 *   宿主「先置 STOP 再读 BUSY」，读到 0 即可断定 worker 此刻不在、之后也不会再进 native 段。
 */

/** 控制块槽位：宿主请求停止。 */
export const ASR_CONTROL_STOP = 0;
/** 控制块槽位：worker 正处于 native 段。 */
export const ASR_CONTROL_BUSY = 1;
/** 控制块槽位数。 */
export const ASR_CONTROL_SLOTS = 2;

/** 加载前要校验 SHA256 的文件（本进程里没校验过的才带上）。 */
export interface AsrVerifyFile {
  path: string;
  sha256: string;
}

export interface AsrWorkerData {
  /** sherpa OfflineRecognizer 构造配置（宿主按模型生成，见 local-models.ts asrRecognizerConfig）。 */
  recognizerConfig: Record<string, unknown>;
  /**
   * 构造识别器之前先校验这些文件的 SHA256：损坏 / 截断的 .onnx 会让 ORT 抛出 C++ 层未捕获的异常，
   * 直接 abort 整个进程（实测），所以模型文件必须先验过再交给 sherpa。
   */
  verify: AsrVerifyFile[];
  /** silero VAD 模型（有就用来跳过没有人声的段——纯噪声 / 静音会让模型凭空出字）；undefined = 不门控。 */
  vadModel?: string;
  /** 单次 decode 的最长音频（秒）：更长的段在 worker 里按静音处切块，控制单次耗时与 ORT 内存峰值。 */
  maxChunkSeconds: number;
  /** 停止握手控制块（宿主已预置 BUSY=1）。 */
  control: Int32Array;
}

/** 宿主 → worker。 */
export type AsrWorkerRequest = { type: 'job'; id: number; wavPath: string } | { type: 'stop' };

/** worker → 宿主。job-error = 单条失败（文件没了 / 格式不对），worker 继续活着；fatal = 模型加载失败，不重启。 */
export type AsrWorkerEvent =
  | { type: 'ready'; loadMs: number }
  | { type: 'result'; id: number; text: string; audioMs: number; decodeMs: number; noSpeech?: boolean; lang?: string; emotion?: string; event?: string }
  | { type: 'job-error'; id: number; error: string }
  | { type: 'fatal'; error: string };
