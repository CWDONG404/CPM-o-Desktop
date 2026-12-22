/**
 * 一次性调模型（不走 ReAct、不进任务列表、不写记忆）：给会话切换的记忆压缩等「单发单收」场景用。
 * 超时按 race 硬放弃（客户端不理会 signal 也照样按时返回），与 routerComplete 同口径。
 */
import type { LlmClient, LlmMessage } from './index';

/** 缺省单次超时（压缩一次 60s 足够；brain.timeoutMs 是任务级的 10 分钟，不适合单发调用）。 */
export const COMPLETE_ONCE_DEFAULT_TIMEOUT_MS = 60_000;

export interface CompleteOnceOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  /** 覆盖模型名（留空沿用 brain.model）。 */
  model?: string;
  /** 覆盖端点（OpenAI 兼容；留空沿用 brain.endpoint）。 */
  endpoint?: string;
  /** 覆盖密钥（留空：端点与 brain 同源时沿用 brain 的密钥）。 */
  apiKey?: string;
}

/** 从 LLM 文本产物中剥出 JSON（容忍围栏 / 前后缀噪声）。解析失败抛错，由调用方折叠。 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // 忽略：继续尝试剥离围栏/噪声
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  if (fenced?.[1] !== undefined) return JSON.parse(fenced[1].trim());
  const start = trimmed.search(/[[{]/);
  if (start === -1) throw new Error('LLM 产物中没有 JSON');
  const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
  if (end <= start) throw new Error('LLM 产物 JSON 不完整');
  return JSON.parse(trimmed.slice(start, end + 1));
}

/** 用给定客户端单发一次：超时 / 外部取消都抛错；返回模型正文原文。 */
export async function runCompleteOnce(client: LlmClient, messages: LlmMessage[], options: CompleteOnceOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? COMPLETE_ONCE_DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (options.signal?.aborted === true) throw new Error('调用已取消');
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  const guard = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(new Error(options.signal?.aborted === true ? '调用已取消' : `模型调用超时（${timeoutMs}ms）`)),
      { once: true },
    );
  });
  try {
    const response = await Promise.race([client.chat(messages, undefined, controller.signal), guard]);
    return response.content;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    controller.abort(); // 已有结果：撤掉仍在途的请求
  }
}
