/**
 * face 注册表：按协商到的协议创建 face（faces/types.ts）。
 */
import { createBridgeV1Face, type BridgeV1FaceOptions } from './bridge-v1';
import type { UserSpeechVadOptions } from '../user-vad';
import { createGptLiveServerFace } from './gpt-live-server';
import { createO5V3ServerFace } from './o5-v3-server';
import type { EvalProtocol, FaceDeps, RelayFace } from './types';

export interface CreateFaceOptions {
  /** bridge-v1：hello 里声明的模型音频采样率。 */
  outRate?: number;
  /** bridge-v1：入站用户音频「说完」判定的 VAD 参数（缺省 user-vad.ts 的两个常量）。 */
  userVad?: UserSpeechVadOptions;
}

const DEFAULT_OUT_RATE = 24_000;

export const FACE_REGISTRY: Readonly<Record<EvalProtocol, (deps: FaceDeps, options: CreateFaceOptions) => RelayFace>> = {
  eval_bridge_v1: (deps, options) =>
    createBridgeV1Face(deps, { outRate: options.outRate ?? DEFAULT_OUT_RATE, ...(options.userVad !== undefined ? { userVad: options.userVad } : {}) } satisfies BridgeV1FaceOptions),
  o5_semantic_v3: (deps) => createO5V3ServerFace(deps),
  gpt_live: (deps) => createGptLiveServerFace(deps),
};

export function createFace(protocol: EvalProtocol, deps: FaceDeps, options: CreateFaceOptions = {}): RelayFace {
  return FACE_REGISTRY[protocol](deps, options);
}

export * from './types';
export { BridgeV1Face, parseToolArguments, SPAN_KIND_FIRST_RESPONSE, SPAN_KIND_FIRST_TOOL_CALL, type BridgeV1FaceOptions } from './bridge-v1';
export { O5V3ServerFace, unitPcm16Of, o5ErrorFrame, O5_UNIT_CHUNKS } from './o5-v3-server';
export { GptLiveServerFace, gptLiveErrorFrame, GPT_LIVE_FRAME_MS, GPT_LIVE_USAGE_INTERVAL_MS, GPT_LIVE_ALLOWED_RATES } from './gpt-live-server';
export { FrameTicker, OutputAudioBuffer } from './frame-ticker';
